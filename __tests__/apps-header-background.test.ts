import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { appNavSchema, DEFAULT_APP_NAV, normaliseNav } from '@/lib/apps/schema'
import { appBrandSpecSchema, brandToSettings } from '@/lib/apps/brand'
import { headerBackgroundSchema, readHeaderBackground } from '@/lib/apps/header-background'
import { cssUrl, headerLook, headerTextOn, legacyBannerCss } from '@/lib/apps/header-look'
import { compileAppSpec } from '@/lib/apps/spec'
import { contrastRatio } from '@/lib/theme/colors'
import { AppIconTile } from '@/components/apps/app-icon'
import { HeaderPreview } from '@/components/apps/header-background-settings'

/**
 * App header backgrounds (lib/apps/header-background.ts, lib/apps/header-look.ts):
 * schema validation, the spec shorthand, existing headers unchanged when the
 * new fields are absent, each style's CSS, text colour by contrast, and the
 * custom icon tile's fallbacks.
 */

const look = (nav: Record<string, unknown>, color: string | null = '#2d7d7d') => headerLook({ color, nav: { ...DEFAULT_APP_NAV, ...nav } })

describe('header background: schema', () => {
  it('accepts every option and refuses bad values', () => {
    expect(headerBackgroundSchema.safeParse({ color: '#112233', gradient_from: '#000000', gradient_to: '#ffffff', gradient_direction: 'to-bottom-right', image_fit: 'contain', image_position: 'top-left', overlay_color: '#000000', overlay_opacity: 60, text: 'light', pattern: 'grid', border_width: 3, border_radius: 'xl' }).success).toBe(true)
    for (const bad of [{ color: 'red' }, { overlay_opacity: 95 }, { pattern: 'stripes' }, { border_width: 0 }, { text: 'white' }, { unknown: 1 }]) expect(headerBackgroundSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    expect(readHeaderBackground({ color: 'nope' })).toEqual({})
  })

  it('the nav takes the new styles, header_background and header_height; old navs parse unchanged', () => {
    const nav = appNavSchema.parse({ header_style: 'gradient', header_background: { gradient_direction: 'to-bottom' }, header_height: 'tall' })
    expect(nav.header_background).toEqual({ gradient_direction: 'to-bottom' })
    expect(nav.header_height).toBe('tall')
    for (const s of ['pattern', 'outline', 'gradient']) expect(appNavSchema.safeParse({ header_style: s }).success).toBe(true)
    const old = normaliseNav({ header_style: 'banner', banner_url: 'https://x.example/b.png' })
    expect(old.header_background).toBeUndefined()
    expect(old.header_height).toBeUndefined()
    expect('header_background' in DEFAULT_APP_NAV).toBe(false)
  })

  it('the spec shorthand maps to nav (null clears)', () => {
    const brand = appBrandSpecSchema.parse({ header: 'banner', banner_url: 'https://cdn.example/h.jpg', header_background: { image_fit: 'cover', overlay_color: '#000000', overlay_opacity: 50 }, header_height: 'tall' })
    const out = brandToSettings(brand, { style: 'tabs', header_background: { pattern: 'dots' } })
    expect(out.nav).toMatchObject({ style: 'tabs', header_style: 'banner', banner_url: 'https://cdn.example/h.jpg', header_height: 'tall', header_background: { image_fit: 'cover', overlay_color: '#000000', overlay_opacity: 50 } })
    const cleared = brandToSettings(appBrandSpecSchema.parse({ header_background: null, header_height: null }), out.nav)
    expect(cleared.nav.header_background).toBeUndefined()
    expect(cleared.nav.header_height).toBeUndefined()
    expect(appBrandSpecSchema.safeParse({ banner_url: 'http://insecure.example/x.png' }).success).toBe(false)
  })

  it('compiles through an app spec', () => {
    const r = compileAppSpec({ app: { name: 'Brand', brand: { accent: '#2d7d7d', header: 'gradient', header_background: { gradient_to: '#e07850' }, header_height: 'tall' }, nav: { style: 'tabs' } }, pages: [{ title: 'Home', widgets: [] }] }, null)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    expect(r.compiled.app!.nav).toMatchObject({ header_style: 'gradient', header_background: { gradient_to: '#e07850' }, header_height: 'tall' })
  })
})

describe('header background: existing headers are unchanged', () => {
  it('plain, tinted, band and colored draw with their classes only (no inline CSS)', () => {
    expect(look({ header_style: 'plain' })).toMatchObject({ boxed: false, onColor: false, css: undefined })
    expect(look({ header_style: 'tinted' })).toMatchObject({ boxed: true, onColor: false, css: undefined })
    expect(look({ header_style: 'band' })).toMatchObject({ boxed: true, onColor: true, css: undefined })
    expect(look({ header_style: 'colored' })).toMatchObject({ boxed: true, onColor: true, css: undefined, height: 'normal' })
  })

  it('a banner without image options keeps the original surface fade; without a URL it is not boxed', () => {
    const url = 'https://cdn.example/b.png'
    expect(look({ header_style: 'banner', banner_url: url }).css).toEqual(legacyBannerCss(url))
    expect(legacyBannerCss(url).backgroundImage).toBe(`linear-gradient(to right, color-mix(in oklab, var(--theme-surface) 85%, transparent), transparent), url("${url}")`)
    expect(look({ header_style: 'banner', banner_url: null }).boxed).toBe(false)
  })

  it('unknown stored values fall back', () => {
    expect(look({ header_style: 'neon', header_height: 'huge' })).toMatchObject({ style: 'plain', height: 'normal' })
  })
})

describe('header background: styles', () => {
  it('solid colour: a custom colour with readable text', () => {
    const l = look({ header_style: 'colored', header_background: { color: '#fde047' } })
    expect(l.css).toEqual({ background: '#fde047', color: '#000000' })
    expect(look({ header_style: 'colored', header_background: { color: '#0b1f3a' } }).css!.color).toBe('#ffffff')
  })

  it('gradient: accent → secondary by default, direction and text by contrast with both ends', () => {
    const l = look({ header_style: 'gradient', secondary_color: '#e07850' })
    expect(l.css!.background).toBe('linear-gradient(to right, #2d7d7d, #e07850)')
    expect(l.onColor).toBe(true)
    const custom = look({ header_style: 'gradient', header_background: { gradient_from: '#ffffff', gradient_to: '#fde047', gradient_direction: 'to-bottom' } })
    expect(custom.css).toEqual({ background: 'linear-gradient(to bottom, #ffffff, #fde047)', color: '#000000' })
    // No app colour: theme variables.
    expect(look({ header_style: 'gradient' }, null).css!.background).toContain('var(--theme-primary)')
  })

  it('banner image: fit, position, tint and text', () => {
    const l = look({ header_style: 'banner', banner_url: '/files/task-files/app-banners/t/x.jpg', header_background: { image_fit: 'contain', image_position: 'bottom-right', overlay_color: '#000000', overlay_opacity: 60 } })
    expect(l.css!.backgroundImage).toBe('linear-gradient(rgb(0 0 0 / 0.6), rgb(0 0 0 / 0.6)), url("/files/task-files/app-banners/t/x.jpg")')
    expect(l.css).toMatchObject({ backgroundSize: 'contain', backgroundPosition: 'right bottom', backgroundRepeat: 'no-repeat', backgroundColor: '#000000', color: '#ffffff' })
    expect(l.onColor).toBe(true)
    // A light tint (below 45%) keeps the surface fade and the theme text.
    const light = look({ header_style: 'banner', banner_url: 'https://x.example/a.png', header_background: { overlay_color: '#000000', overlay_opacity: 20 } })
    expect(light.onColor).toBe(false)
    expect(light.css!.backgroundImage).toContain('var(--theme-surface)')
    // Forced light text without a strong tint gets a shadow.
    expect(look({ header_style: 'banner', banner_url: 'https://x.example/a.png', header_background: { text: 'light' } }).css).toMatchObject({ color: '#ffffff', textShadow: expect.stringContaining('rgb(0 0 0') })
  })

  it('accepts an uploaded image reference (storage://) and draws it from its served address', () => {
    const ref = 'storage://task-files/app-banners/t1/0a9e0000-0000-4000-8000-000000000001.jpg'
    expect(appNavSchema.safeParse({ banner_url: ref }).success).toBe(true)
    expect(appNavSchema.safeParse({ banner_url: 'storage://logos/x.png' }).success).toBe(false)
    expect(appBrandSpecSchema.safeParse({ banner_url: ref }).success).toBe(true)
    const css = look({ header_style: 'banner', banner_url: ref, header_background: { image_fit: 'cover' } }).css!
    // Resolved to the configured provider's address (/files/… or the Supabase public path).
    expect(css.backgroundImage).toMatch(/url\("\/[^"]*task-files\/app-banners\/t1\/0a9e0000-0000-4000-8000-000000000001\.jpg"\)/)
    expect(css.backgroundImage).not.toContain('storage://')
  })

  it('escapes the image URL inside url("…")', () => {
    expect(cssUrl('https://x.example/a".png')).toBe('https://x.example/a\\".png')
    expect(look({ header_style: 'banner', banner_url: 'https://x.example/a")b.png', header_background: { image_fit: 'cover' } }).css!.backgroundImage).toContain('url("https://x.example/a\\")b.png")')
  })

  it('pattern and outline: mode-safe mark colours, width and radius', () => {
    expect(look({ header_style: 'pattern' })).toMatchObject({ pattern: 'dots', boxed: true, onColor: false, css: undefined })
    const p = look({ header_style: 'pattern', header_background: { pattern: 'diagonal', color: '#0b1f3a' } })
    expect(p.pattern).toBe('diagonal')
    expect(p.css!['--app-hdr-mark-l']).toBe('#0b1f3a')
    expect(contrastRatio(p.css!['--app-hdr-mark-d'], '#18181b')!).toBeGreaterThanOrEqual(4.5)
    const o = look({ header_style: 'outline', header_background: { border_width: 3, border_radius: 'xl' } })
    expect(o.css).toEqual({ borderWidth: '3px', borderRadius: '24px' })
    expect(look({ header_style: 'outline' }).css).toEqual({ borderWidth: '2px' })
  })

  it('the title on a fixed-colour header takes the header colour (beats the global h1 rule)', async () => {
    const { readFileSync } = await import('node:fs')
    expect(readFileSync('app/globals.css', 'utf8')).toMatch(/h1, h2, h3, h4 \{\s*color: var\(--theme-card-text\)/)
    expect(readFileSync('components/apps/apps.css', 'utf8')).toContain('.app-header-colored [data-app-title] { color: inherit; }')
  })

  it('height applies to boxed headers', () => {
    expect(look({ header_style: 'band', header_height: 'tall' }).height).toBe('tall')
    expect(look({ header_style: 'colored', header_height: 'compact' }).height).toBe('compact')
  })

  it('auto text reads on every fill (AA large at least)', () => {
    for (const pair of [['#2d7d7d', '#e07850'], ['#fde047', '#ffffff'], ['#000000', '#0b1f3a'], ['#7c3aed', '#e11d48']]) {
      const t = headerTextOn('auto', pair)
      for (const f of pair) expect(contrastRatio(t, f)!, `${t} on ${f}`).toBeGreaterThanOrEqual(3)
    }
    expect(headerTextOn('light', ['#ffffff'])).toBe('#ffffff')
    expect(headerTextOn('dark', ['#000000'])).toBe('#000000')
  })

  it('the settings preview renders the chosen background', () => {
    const html = renderToStaticMarkup(createElement(HeaderPreview, { app: { name: 'Expenses', subtitle: 'Claims', icon: 'Receipt', color: '#2d7d7d' }, nav: appNavSchema.parse({ header_style: 'gradient', header_height: 'tall', secondary_color: '#e07850' }) }))
    expect(html).toContain('linear-gradient(to right, #2d7d7d, #e07850)')
    expect(html).toContain('data-app-header-height="tall"')
    expect(html).toContain('Expenses')
  })
})

describe('custom app icons: tile fallbacks', () => {
  const ICON = '0a9e0000-0000-4000-8000-000000000040'
  const render = (icons: unknown[] | undefined, icon: string | null) => {
    const client = new QueryClient()
    if (icons) client.setQueryData(['apps', 'icons'], icons)
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(AppIconTile, { icon, color: '#2d7d7d', size: 'lg' })))
  }

  it('a filled (logo) icon draws edge to edge without the app colour', () => {
    const html = render([{ id: ICON, token: `svg:${ICON}`, name: 'Logo', url: 'https://files.example/task-files/app-icons/t/x.png', tint: false, format: 'png', fill: true }], `svg:${ICON}`)
    expect(html).toContain('data-app-icon-fill')
    expect(html).toContain('<img')
    expect(html).toContain('object-cover')
    expect(html).not.toContain('background:#2d7d7d')
  })

  it('an uploaded icon that does not fill sits on the app colour; built-in names never read the library', () => {
    const html = render([{ id: ICON, token: `svg:${ICON}`, name: 'Glyph', url: 'https://files.example/a.svg', tint: false }], `svg:${ICON}`)
    expect(html).not.toContain('data-app-icon-fill')
    expect(html).toContain('background:#2d7d7d')
    // No QueryClientProvider needed for lucide icons (the tile never calls the library hook).
    expect(renderToStaticMarkup(createElement(AppIconTile, { icon: 'Briefcase', color: null }))).toContain('<svg')
  })

  it('an icon missing from the library (or no icon) falls back without breaking', () => {
    expect(render([], `svg:${ICON}`)).toContain('background:#2d7d7d')
    expect(render(undefined, null)).toContain('<svg')
  })
})
