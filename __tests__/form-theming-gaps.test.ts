/**
 * Form theming gaps found building the "Capital expenditure request"
 * showcase (Dec 2026): banner text contrast, List column widths, the heading
 * font on section titles, the page gradient on long forms and rating
 * symbols that ignored the theme accent. Each is a theme / field setting:
 * schema + defaults, the pure helpers, and the server-rendered markup.
 */
import { readFileSync } from 'node:fs'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  FORM_PAGE_HOST_CLASS, FormThemeOverridesSchema, bannerTextColor, formAccentGraphic, formHeaderColors, formThemeVars, parseFormThemeOverrides,
} from '@/lib/forms/form-theme'
import {
  listColumnLayout, listColumnWidthLabel, normalizeListColumnWidth, normalizeListConfig, parseListColumnWidth,
} from '@/lib/forms/list-field'
import { normalizeSurveyConfig } from '@/lib/forms/survey/controls'
import { contrastRatio } from '@/lib/theme/colors'
import { DEFAULT_THEME_PRESET_ID, presetToWorkspaceTheme } from '@/lib/theme/presets'
import { FormSectionBlock } from '@/components/forms/form-section'
import { FormHeaderBlock } from '@/components/forms/form-shell'
import { ListColGroup, tableLayoutStyle } from '@/components/forms/list-field'
import { ratingColor } from '@/components/forms/survey/survey-controls'

const base = presetToWorkspaceTheme(DEFAULT_THEME_PRESET_ID)!.colors.light

describe('1. header banner text colour', () => {
  it('banner_text_color is an optional theme header setting (old themes parse unchanged)', () => {
    const old = { header: { enabled: true, banner_color: '#0f3d3e' } }
    expect(parseFormThemeOverrides(old)).toEqual(old)
    expect(FormThemeOverridesSchema.safeParse({ header: { enabled: true, banner_color: '#0f3d3e', banner_text_color: '#f2c14e' } }).success).toBe(true)
    expect(FormThemeOverridesSchema.safeParse({ header: { enabled: true, banner_text_color: 'url(x)' } }).success).toBe(false)
  })

  it('defaults to a readable colour on dark and light banners', () => {
    for (const banner of ['#0f3d3e', '#1b2a2f', '#f2c14e', '#ffffff', '#0f6e6e', '#777777']) {
      const c = formHeaderColors({ header: { enabled: true, banner_color: banner } })!
      expect(contrastRatio(c.text, c.background)!).toBeGreaterThanOrEqual(4.5)
    }
    expect(formHeaderColors({ header: { enabled: true, banner_color: '#0f3d3e' } })!.text.toLowerCase()).toMatch(/^#f|white|255/)
  })

  it('a chosen colour is used when it reads, raised to AA when it does not', () => {
    expect(bannerTextColor('#0f3d3e', '#f2c14e')).toBe('#f2c14e')
    const raised = bannerTextColor('#0f3d3e', '#2a5a5b')
    expect(raised).not.toBe('#2a5a5b')
    expect(contrastRatio(raised, '#0f3d3e')!).toBeGreaterThanOrEqual(4.5)
    const c = formHeaderColors({ header: { enabled: true, banner_color: '#0f3d3e', banner_text_color: '#0f3d3e' } })!
    expect(contrastRatio(c.text, c.background)!).toBeGreaterThanOrEqual(4.5)
  })

  it('the header title and subtitle carry the banner text colour (headings would otherwise take the card text)', () => {
    const html = renderToStaticMarkup(h(FormHeaderBlock, {
      header: { enabled: true, image: 'none', title: 'Capital expenditure request', subtitle: 'Fernhill', banner: true },
      values: {},
      overrides: { header: { enabled: false, banner_color: '#0f3d3e', banner_text_color: '#f2c14e' } },
    }))
    expect(html).toMatch(/<h2[^>]*style="color:#f2c14e"[^>]*>Capital expenditure request<\/h2>/)
    expect(html).toMatch(/<p[^>]*style="color:#f2c14e"[^>]*>Fernhill<\/p>/)
    expect(html).toContain('data-form-header-banner')
  })
})

describe('2. List column widths', () => {
  it('parses auto, px (bare numbers too) and fr, clamped', () => {
    expect(parseListColumnWidth(undefined)).toEqual({ kind: 'auto' })
    expect(parseListColumnWidth('auto')).toEqual({ kind: 'auto' })
    expect(parseListColumnWidth('120px')).toEqual({ kind: 'px', px: 120 })
    expect(parseListColumnWidth(96)).toEqual({ kind: 'px', px: 96 })
    expect(parseListColumnWidth('2 fr')).toEqual({ kind: 'fr', fr: 2 })
    expect(parseListColumnWidth('5px')).toEqual({ kind: 'px', px: 40 })
    expect(parseListColumnWidth('99fr')).toEqual({ kind: 'fr', fr: 10 })
    expect(parseListColumnWidth('50%')).toBeNull()
    expect(parseListColumnWidth('calc(1px)')).toBeNull()
    expect(parseListColumnWidth('-2fr')).toBeNull()
  })

  it('stores a canonical value; auto and junk are not stored', () => {
    expect(normalizeListColumnWidth(' 1.5FR ')).toBe('1.5fr')
    expect(normalizeListColumnWidth(160)).toBe('160px')
    expect(normalizeListColumnWidth('auto')).toBeUndefined()
    expect(normalizeListColumnWidth('wide')).toBeUndefined()
    const config = normalizeListConfig({ columns: [{ key: 'item', label: 'Item', type: 'text', width: '3fr' }, { key: 'qty', label: 'Qty', type: 'number', width: 'nope' }] })
    expect(config.columns[0].width).toBe('3fr')
    expect('width' in config.columns[1]).toBe(false)
    expect(listColumnWidthLabel('96px')).toBe('96 px')
    expect(listColumnWidthLabel(undefined)).toBe('Auto')
  })

  it('no widths: null (the content-sized table every List drew before)', () => {
    expect(listColumnLayout([{ key: 'a' }, { key: 'b' }])).toBeNull()
  })

  it('px columns are fixed; fr and auto (1fr) share the free width; phones get a min-width to scroll', () => {
    const layout = listColumnLayout([
      { key: 'description', width: '3fr' }, { key: 'quantity', width: '96px' }, { key: 'unit_price', width: '1.5fr' }, { key: 'total', width: '160px' }, { key: 'note' },
    ], { chromePx: 100, minShare: 100 })!
    expect(layout.widths).toEqual({ description: '54.55%', quantity: '96px', unit_price: '27.27%', total: '160px', note: '18.18%' })
    expect(layout.minWidth).toBe(100 + 96 + 160 + 300 + 150 + 100)
  })

  it('renders a <colgroup> and a fixed table layout', () => {
    const layout = listColumnLayout([{ key: 'item', width: '2fr' }, { key: 'qty', width: '80px' }], { chromePx: 88 })!
    const html = renderToStaticMarkup(h('table', null, h(ListColGroup, { columns: [{ key: 'item' }, { key: 'qty' }], layout, lead: [40], trail: [48] })))
    expect(html).toBe('<table><colgroup><col style="width:40px"/><col style="width:100%" data-list-col="item"/><col style="width:80px" data-list-col="qty"/><col style="width:48px"/></colgroup></table>')
    expect(tableLayoutStyle(layout)).toEqual({ tableLayout: 'fixed', minWidth: `${layout.minWidth}px` })
    expect(tableLayoutStyle(null)).toBeUndefined()
  })
})

describe('3. heading font on section titles', () => {
  const css = readFileSync('app/globals.css', 'utf8')
  it('the theme heading font rule covers h1–h4 and [data-form-heading]', () => {
    expect(css).toMatch(/\[data-form-heading-font\] :is\(h1, h2, h3, h4, \[data-form-heading\]\)\s*\{\s*font-family: var\(--form-heading-font\)/)
  })
  it('section titles are marked as headings (plain and collapsible)', () => {
    const section = { key: 'costs', title: 'Costs' }
    for (const collapsible of [false, true]) {
      const html = renderToStaticMarkup(h(FormSectionBlock, { section: { ...section, collapsible }, idPrefix: 'f-', included: true, collapsed: false, readOnly: false, onToggle: () => {}, children: null }))
      expect(html).toMatch(/<span[^>]*data-form-heading="(?:true)?"[^>]*>Costs<\/span>/)
    }
  })
  it('the form header title is marked as a heading too', () => {
    const html = renderToStaticMarkup(h(FormHeaderBlock, { header: { enabled: true, image: 'none', title: 'Capex' }, values: {} }))
    expect(html).toMatch(/<h2[^>]*data-form-heading="(?:true)?"[^>]*>Capex<\/h2>/)
  })
  it('a heading font sets --form-heading-font', () => {
    // Fraunces is bundled (the display face); any other family is named.
    expect(formThemeVars({ heading_font: { source: 'google', family: 'Fraunces' } }, base, 'light')['--form-heading-font']).toContain('var(--font-display)')
    expect(formThemeVars({ heading_font: { source: 'google', family: 'Lora' } }, base, 'light')['--form-heading-font']).toContain('Lora')
  })
})

describe('4. page gradient covers the whole page', () => {
  it('the canvas fills its page host (absolute, not viewport-fixed) and form link pages are hosts', () => {
    const scope = readFileSync('components/forms/form-theme-scope.tsx', 'utf8')
    expect(scope).toMatch(/className="pointer-events-none absolute inset-0 -z-10"[^>]*data-form-canvas/)
    expect(scope).not.toMatch(/fixed inset-0[^\n]*data-form-canvas/)
    expect(FORM_PAGE_HOST_CLASS).toBe('relative isolate')
    for (const host of ['components/forms/form-link-page.tsx', 'app/p/layout.tsx']) expect(readFileSync(host, 'utf8')).toContain('FORM_PAGE_HOST_CLASS')
  })
})

describe('5. rating colour', () => {
  it('a theme accent becomes the rating colour, kept 3:1 on the card', () => {
    const vars = formThemeVars({ colors: { light: { accent: '#0f6e6e', background: '#ffffff' } } }, base, 'light')
    expect(vars['--form-rating-color']).toBe('#0f6e6e')
    expect(formThemeVars({ radius: 4 }, base, 'light')['--form-rating-color']).toBeUndefined()
    const onDark = formAccentGraphic('#0f3d3e', '#111111')
    expect(contrastRatio(onDark, '#111111')!).toBeGreaterThanOrEqual(3)
  })
  it('survey.color is a per-field override (#rrggbb only)', () => {
    expect(normalizeSurveyConfig('rating', { color: '#AA3300' })).toEqual({ color: '#aa3300' })
    expect(normalizeSurveyConfig('rating', { color: 'red; x' })).toBeUndefined()
    expect(normalizeSurveyConfig('nps', { color: '#aa3300' })).toBeUndefined()
  })
  it('the glyph colour: field colour, else the theme rating colour, else the classic colour', () => {
    expect(ratingColor('star', '#aa3300')).toBe('#aa3300')
    expect(ratingColor('star')).toBe('var(--form-rating-color, var(--theme-warning))')
    expect(ratingColor('heart')).toBe('var(--theme-danger)')
    expect(ratingColor('star', 'url(x)')).toBe('var(--form-rating-color, var(--theme-warning))')
  })
})
