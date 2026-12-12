import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  BRAND_SURFACES, CARD_PAD_PX, DEFAULT_CHART, GRID_GAP_PX, appBrand, appBrandSpecSchema, brandChartPalette, brandColorFor, brandCssVars, brandTextFor, brandToSettings, cardChromePx, hueOf, readableOnFill,
} from '@/lib/apps/brand'
import { DEFAULT_APP_NAV, appNavSchema } from '@/lib/apps/schema'
import { compileAppSpec } from '@/lib/apps/spec'
import { contrastRatio } from '@/lib/theme/colors'
import { contentBudgetForRows, displayLayout } from '@/lib/apps/grid'
import { rowsForHeight } from '@/lib/home/layout'
import { ACCENT_VAR } from '@/lib/apps/colors'

/**
 * App brand (lib/apps/brand.ts): the option set (accent, secondary, header,
 * density, radius), mode-safe colours (the contrast guard: every brand
 * colour reaches 3:1 on cards and 4.5:1 as text, light and dark), the chart
 * palette led by the brand, the spec shorthand and the CSS it sets.
 */

const NORTHWIND = { accent: '#2D7D7D', secondary: '#E07850' }
// A spread of real brand colours, including the hard ones: pale yellow, near-black navy, mid grey, neon green.
const BRANDS = ['#2D7D7D', '#E07850', '#FDE047', '#0B1F3A', '#808080', '#39FF14', '#7C3AED', '#E11D48', '#FFFFFF', '#000000', '#0EA5E9', '#B45309']

describe('app brand: options', () => {
  it('defaults look good without any setting (plain header, comfortable, md corners)', () => {
    expect(appBrand({ color: null, nav: DEFAULT_APP_NAV })).toEqual({ accent: null, secondary: null, header: 'plain', density: 'comfortable', radius: 'md' })
    expect(DEFAULT_APP_NAV.radius).toBe('md')
    expect(DEFAULT_APP_NAV.secondary_color ?? null).toBeNull()
  })

  it("Northwind's palette is expressible in nav + colour", () => {
    const nav = appNavSchema.parse({ header_style: 'band', secondary_color: NORTHWIND.secondary, radius: 'lg' })
    expect(appBrand({ color: NORTHWIND.accent, nav })).toEqual({ accent: '#2D7D7D', secondary: '#E07850', header: 'band', density: 'comfortable', radius: 'lg' })
    expect(appNavSchema.safeParse({ header_style: 'tinted' }).success).toBe(true)
    expect(appNavSchema.safeParse({ secondary_color: 'coral' }).success).toBe(false)
    expect(appNavSchema.safeParse({ radius: 'xl' }).success).toBe(false)
  })

  it('unknown stored values fall back to the defaults', () => {
    expect(appBrand({ color: 'teal', nav: { header_style: 'neon', radius: 'huge', secondary_color: 'x' } })).toEqual({ accent: null, secondary: null, header: 'plain', density: 'comfortable', radius: 'md' })
  })
})

describe('app brand: contrast guards', () => {
  it.each(BRANDS)('%s reaches 3:1 as a mark and 4.5:1 as text on every card surface, light and dark', (hex) => {
    for (const mode of ['light', 'dark'] as const) {
      const mark = brandColorFor(hex, mode)
      const text = brandTextFor(hex, mode)
      for (const bg of BRAND_SURFACES[mode]) {
        expect(contrastRatio(mark, bg)!, `${hex} mark on ${bg}`).toBeGreaterThanOrEqual(3)
        expect(contrastRatio(text, bg)!, `${hex} text on ${bg}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('keeps a colour that already passes (no needless shift)', () => {
    expect(brandColorFor('#2d7d7d', 'light')).toBe('#2d7d7d')
    // On a dark canvas marks aim for 4.5:1: the deep teal is lifted, same family.
    expect(brandColorFor('#2d7d7d', 'dark')).not.toBe('#2d7d7d')
    // A deep navy is too dark for a dark canvas: lightened, same family.
    const dark = brandColorFor('#0B1F3A', 'dark')
    expect(dark).not.toBe('#0b1f3a')
    expect(Math.abs((hueOf(dark) ?? 0) - (hueOf('#0B1F3A') ?? 0))).toBeLessThan(6)
  })

  it.each(BRANDS)('text on a %s fill is black or white, whichever reads (AA large at least)', (hex) => {
    const fg = readableOnFill(hex)
    expect(contrastRatio(fg, hex)!).toBeGreaterThanOrEqual(3)
  })

  it('the default chart palette itself passes 3:1 on its mode', () => {
    for (const mode of ['light', 'dark'] as const) for (const c of DEFAULT_CHART[mode]) expect(contrastRatio(c, BRAND_SURFACES[mode][0])!, `${c} ${mode}`).toBeGreaterThanOrEqual(3)
  })
})

describe('app brand: chart palette', () => {
  it('no accent: the default palette', () => {
    expect(brandChartPalette(null, null, 'light')).toEqual([...DEFAULT_CHART.light])
  })

  it('leads with the accent and the secondary, drops look-alike hues, always eight colours', () => {
    const p = brandChartPalette(NORTHWIND.accent, NORTHWIND.secondary, 'light')
    expect(p).toHaveLength(8)
    expect(p[0]).toBe(brandColorFor(NORTHWIND.accent, 'light'))
    expect(p[1]).toBe(brandColorFor(NORTHWIND.secondary, 'light'))
    // The default teal sits next to the brand teal: left out (topping up a short palette takes the most distinct hues first).
    expect(p).not.toContain('#0d9488')
    expect(new Set(p).size).toBe(8)
    for (const mode of ['light', 'dark'] as const) for (const c of brandChartPalette(NORTHWIND.accent, NORTHWIND.secondary, mode)) expect(contrastRatio(c, BRAND_SURFACES[mode][0])!).toBeGreaterThanOrEqual(3)
  })
})

describe('app brand: CSS variables', () => {
  it('shape tokens always; colour tokens only with an accent', () => {
    const plain = brandCssVars(appBrand({ color: null, nav: DEFAULT_APP_NAV }))
    expect(plain).toEqual({ '--app-radius': '12px', '--app-radius-control': '8px', '--app-card-pad': '16px', '--app-gap': '16px' })
    const vars = brandCssVars(appBrand({ color: NORTHWIND.accent, nav: { header_style: 'band', secondary_color: NORTHWIND.secondary, radius: 'lg', density: 'compact' } }))
    expect(vars['--app-radius']).toBe('16px')
    expect(vars['--app-card-pad']).toBe('12px')
    expect(vars['--app-gap']).toBe('12px')
    expect(vars['--app-accent']).toBe('#2D7D7D')
    expect(vars['--app-accent-fg']).toBe('#ffffff')
    expect(vars['--app-chart-1-d']).toBe(brandColorFor(NORTHWIND.accent, 'dark'))
    expect(vars['--app-secondary-l']).toBe(brandColorFor(NORTHWIND.secondary, 'light'))
    expect(vars['--app-band']).toContain('linear-gradient')
  })

  it('apps.css picks the light / dark pair for every brand variable it reads', () => {
    const css = readFileSync('components/apps/apps.css', 'utf8')
    for (let i = 1; i <= 8; i++) {
      expect(css).toContain(`--app-chart-${i}: var(--app-chart-${i}-l)`)
      expect(css).toContain(`--app-chart-${i}: var(--app-chart-${i}-d)`)
    }
    expect(css).toMatch(/--app-mark: var\(--app-accent-l/)
    expect(css).toMatch(/--app-mark: var\(--app-accent-d/)
    expect(css).toMatch(/--app-accent-text: var\(--app-accent-text-d/)
  })

  it('named KPI accents are fixed tones, not palette slots (a brand palette never repaints "teal")', () => {
    expect(ACCENT_VAR.teal).toBe('var(--app-tone-teal)')
    expect(Object.values(ACCENT_VAR).every((v) => !v.includes('app-chart'))).toBe(true)
  })
})

describe('app brand: density and the grid maths', () => {
  it('card chrome and gaps per density', () => {
    expect(cardChromePx('comfortable')).toBe(CARD_PAD_PX.comfortable * 2 + 2)
    expect(cardChromePx('compact')).toBe(26)
    expect(GRID_GAP_PX.comfortable).toBe(16)
  })

  it('rows for a measured height follow the gap; the default stays Home’s 12px', () => {
    expect(rowsForHeight(200)).toBe(5)
    expect(rowsForHeight(200, 16)).toBe(4)
    expect(rowsForHeight(208, 16)).toBe(4)
    expect(rowsForHeight(209, 16)).toBe(5)
    // A card of 5 rows at 16px gaps with 16px padding holds less list than the Home default.
    expect(contentBudgetForRows(5)).toBe(190)
    expect(contentBudgetForRows(5, true, 16, 34)).toBe(5 * 56 - 16 - 34 - 32)
  })

  it('auto-height bands use the gap they are drawn with', () => {
    const defs = () => ({ minH: 2, maxH: 20, minW: 1, maxW: 12 })
    const auto = new Map([['a', { px: 208, cap: 10 }]])
    expect(displayLayout([{ id: 'a', w: 12, h: 8 }], defs, { auto, gap: 16 })[0].h).toBe(4)
    expect(displayLayout([{ id: 'a', w: 12, h: 8 }], defs, { auto })[0].h).toBe(5)
  })
})

describe('app brand: spec shorthand', () => {
  it('brandToSettings: accent → colour, the rest merged into nav (keys left out stay)', () => {
    expect(brandToSettings({ accent: '#2D7D7D', secondary: '#E07850', header: 'band', radius: 'lg' }, { style: 'sidebar', density: 'compact' }))
      .toEqual({ color: '#2D7D7D', nav: { style: 'sidebar', density: 'compact', header_style: 'band', radius: 'lg', secondary_color: '#E07850' } })
    expect(brandToSettings({ header: 'tinted' }, null)).toEqual({ nav: { header_style: 'tinted' } })
    expect(appBrandSpecSchema.safeParse({ accent: 'teal' }).success).toBe(false)
    expect(appBrandSpecSchema.safeParse({ glow: true }).success).toBe(false)
  })

  it('a new app with app.brand compiles to colour + nav', () => {
    const r = compileAppSpec({ app: { name: 'Marketplace', brand: { accent: '#2D7D7D', secondary: '#E07850', header: 'band', radius: 'lg' }, nav: { style: 'tabs' } }, pages: [{ title: 'Home', widgets: [] }] }, null)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    const app = r.compiled.app!
    expect(app.color).toBe('#2D7D7D')
    expect(app.nav).toMatchObject({ style: 'tabs', header_style: 'band', radius: 'lg', secondary_color: '#E07850' })
    expect('brand' in app).toBe(false)
  })

  it('a bad brand value is a plain-language error', () => {
    const r = compileAppSpec({ app: { name: 'X', brand: { header: 'neon' } }, pages: [] }, null)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join('\n')).toMatch(/app\.brand › header: use one of "plain", "tinted", "band", "colored", "gradient", "banner", "pattern", "outline"/)
  })
})
