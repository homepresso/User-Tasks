import { describe, expect, it } from 'vitest'
import { appNavSchema, DEFAULT_APP_NAV } from '@/lib/apps/schema'
import { appBrand, appBrandSpecSchema, brandCssVars, brandToSettings } from '@/lib/apps/brand'
import {
  COLOR_PRESETS, COLOR_ROLE_KEYS, NEUTRAL, appColorRoles, colorRolesFromTheme, colorRolesSchema, darkSurfaceFor, readColorRoles, resolveRole,
} from '@/lib/apps/color-roles'
import { compileAppSpec } from '@/lib/apps/spec'
import { contrastRatio } from '@/lib/theme/colors'
import { appBrandAttrs, appBrandStyle } from '@/components/apps/app-icon'

/**
 * App colour roles (lib/apps/color-roles.ts): schema, the no-roles fallback
 * (identical CSS variables to before), dark-mode derivation, auto text and
 * contrast warnings, presets and loading from a saved workspace theme.
 */

const ACCENT = '#2d7d7d', SECONDARY = '#e07850'
const app = (colors?: Record<string, unknown>, nav: Record<string, unknown> = {}) => ({ color: ACCENT, nav: { ...DEFAULT_APP_NAV, secondary_color: SECONDARY, ...nav, ...(colors ? { colors } : {}) } })

describe('colour roles: schema', () => {
  it('takes hex, tokens, { light, dark } and auto for text roles', () => {
    expect(colorRolesSchema.safeParse({ nav_bg: '#0f172a', nav_text: 'auto', button_bg: 'accent', link: 'secondary', status_neutral: 'neutral', page_bg: { light: '#f8fafc', dark: '#0b1120' }, card_bg: { light: '#ffffff' }, chart: ['#0ea5e9', 'secondary', { light: '#111111', dark: '#eeeeee' }] }).success).toBe(true)
  })

  it('refuses bad values', () => {
    for (const bad of [{ nav_bg: 'navy' }, { nav_bg: 'auto' }, { nope: '#000000' }, { chart: [] }, { chart: Array(9).fill('#000000') }, { page_bg: { dark: '#000000' } }]) {
      expect(colorRolesSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
    }
    expect(readColorRoles({ nav_bg: 'navy' })).toEqual({})
  })

  it('lives in nav.colors and the spec shorthand app.brand.colors (null clears)', () => {
    expect(appNavSchema.safeParse({ colors: { nav_bg: '#000000' } }).success).toBe(true)
    const brand = appBrandSpecSchema.parse({ colors: { nav_bg: '#0f172a', nav_text: 'auto' } })
    const out = brandToSettings(brand, { style: 'sidebar' })
    expect(out.nav).toEqual({ style: 'sidebar', colors: { nav_bg: '#0f172a', nav_text: 'auto' } })
    expect(brandToSettings(appBrandSpecSchema.parse({ colors: null }), out.nav).nav).toEqual({ style: 'sidebar' })
    const r = compileAppSpec({ app: { name: 'C', brand: { accent: ACCENT, colors: { button_bg: 'secondary', chart: ['#0ea5e9'] } }, nav: { style: 'tabs' } }, pages: [{ title: 'Home', widgets: [] }] }, null)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (r.ok) expect(r.compiled.app!.nav).toMatchObject({ colors: { button_bg: 'secondary', chart: ['#0ea5e9'] } })
    const bad = compileAppSpec({ app: { name: 'C', brand: { colors: { nav_bg: 'navy' } } }, pages: [] }, null)
    expect(bad.ok).toBe(false)
  })
})

describe('colour roles: no roles means no change', () => {
  it('returns no variables, no roles, no warnings', () => {
    expect(appColorRoles(app())).toEqual({ vars: {}, roles: [], warnings: [], resolved: {} })
    expect(appColorRoles({ color: null, nav: null }).vars).toEqual({})
  })

  it('the app root CSS variables and attributes are identical to the brand alone', () => {
    for (const a of [app(), { color: null, nav: DEFAULT_APP_NAV }, app(undefined, { header_style: 'band', radius: 'lg' })]) {
      expect(appBrandStyle(a as never)).toEqual(brandCssVars(appBrand(a as never)))
      expect(appBrandAttrs(a as never)['data-app-colors']).toBeUndefined()
    }
  })
})

describe('colour roles: resolution and dark mode', () => {
  it('sets light / dark variables and the role list', () => {
    const r = appColorRoles(app({ nav_bg: '#ffffff', link: 'accent' }))
    // The menu text follows the menu background automatically (auto), so it is set too.
    expect(r.roles).toEqual(['nav_bg', 'link', 'nav_text'])
    expect(r.vars['--app-c-nav_bg-l']).toBe('#ffffff')
    expect(r.vars['--app-c-link-l']).toBe(ACCENT)
    expect(appBrandAttrs(app({ nav_bg: '#ffffff', link: 'accent' }) as never)['data-app-colors']).toBe('nav_bg link nav_text')
  })

  it('derives a dark surface of the same family for light backgrounds; dark backgrounds stay', () => {
    const dark = darkSurfaceFor('#f0f7ff')
    expect(contrastRatio(dark, '#000000')!).toBeLessThan(2)
    expect(contrastRatio('#f4f4f5', dark)!).toBeGreaterThanOrEqual(10)
    expect(darkSurfaceFor('#0f172a')).toBe('#0f172a')
    expect(darkSurfaceFor('#ffffff')).not.toBe('#ffffff')
  })

  it('marks are lifted to 4.5:1 on dark cards; fills keep their colour; explicit dark values win', () => {
    const mark = resolveRole('#0b1f3a', 'mark', { accent: ACCENT, secondary: null })!
    expect(mark.light).toBe('#0b1f3a')
    expect(contrastRatio(mark.dark, '#18181b')!).toBeGreaterThanOrEqual(4.5)
    expect(resolveRole('#7c3aed', 'fill', { accent: null, secondary: null })).toEqual({ light: '#7c3aed', dark: '#7c3aed' })
    expect(resolveRole({ light: '#ffffff', dark: '#123456' }, 'surface', { accent: null, secondary: null })).toEqual({ light: '#ffffff', dark: '#123456' })
  })

  it('tokens follow the brand per mode; accent without an app colour leaves the role to its default', () => {
    expect(resolveRole('neutral', 'mark', { accent: null, secondary: null })).toEqual(NEUTRAL)
    expect(resolveRole('secondary', 'fill', { accent: ACCENT, secondary: SECONDARY })!.light).toBe(SECONDARY)
    expect(resolveRole('accent', 'mark', { accent: null, secondary: null })).toBeNull()
    expect(appColorRoles({ color: null, nav: { colors: { link: 'accent' } } }).roles).toEqual([])
  })

  it('status tones and the chart palette (filled to eight series)', () => {
    const r = appColorRoles(app({ status_success: '#15803d', chart: ['#0ea5e9', 'secondary'] }))
    expect(r.vars['--app-c-status_success-l']).toBe('#15803d')
    expect(r.vars['--app-chart-1-l']).toBe('#0ea5e9')
    expect(r.vars['--app-chart-2-l']).toBe(SECONDARY)
    for (let i = 1; i <= 8; i++) { expect(r.vars[`--app-chart-${i}-l`], `l${i}`).toMatch(/^#/); expect(r.vars[`--app-chart-${i}-d`], `d${i}`).toMatch(/^#/) }
    expect(r.roles).toContain('chart')
  })
})

describe('colour roles: text and contrast', () => {
  it('auto text is black or white on its background, per mode', () => {
    const r = appColorRoles(app({ nav_bg: '#0f172a', nav_text: 'auto' }))
    expect(r.resolved.nav_text).toEqual({ light: '#ffffff', dark: '#ffffff' })
    const light = appColorRoles(app({ nav_bg: '#f8fafc', nav_text: 'auto' }))
    expect(light.resolved.nav_text!.light).toBe('#0f172a')
    // Dark mode: the derived dark surface takes light text.
    expect(light.resolved.nav_text!.dark).toBe('#ffffff')
    expect(light.warnings).toEqual([])
  })

  it('a background without its text role gets readable text automatically', () => {
    const r = appColorRoles(app({ button_bg: '#fde047' }))
    expect(r.resolved.button_text!.light).toBe('#0f172a')
    expect(r.roles).toContain('button_text')
  })

  it('warns when a chosen text colour is below 4.5:1 (3:1 for icons), per mode', () => {
    const r = appColorRoles(app({ nav_bg: '#ffffff', nav_text: { light: '#cccccc', dark: '#ffffff' } }))
    expect(r.warnings).toEqual([expect.objectContaining({ role: 'nav_text', against: 'nav_bg', mode: 'light', required: 4.5 })])
    expect(r.warnings[0].ratio).toBeLessThan(4.5)
    const icon = appColorRoles(app({ kpi_icon: { light: '#eeeeee', dark: '#eeeeee' }, kpi_icon_bg: { light: '#ffffff', dark: '#ffffff' } }))
    expect(icon.warnings.map((w) => [w.role, w.required])).toContainEqual(['kpi_icon', 3])
    const links = appColorRoles(app({ link: { light: '#fde047', dark: '#fde047' } }))
    expect(links.warnings.some((w) => w.role === 'link' && w.mode === 'light')).toBe(true)
  })

  it('a derived dark text is re-checked on the dark background', () => {
    const r = appColorRoles(app({ table_header_bg: '#f1f5f9', table_header_text: '#334155' }))
    expect(r.warnings.filter((w) => w.role === 'table_header_text')).toEqual([])
    expect(contrastRatio(r.resolved.table_header_text!.dark, r.resolved.table_header_bg!.dark)!).toBeGreaterThanOrEqual(4.5)
  })

  it('the header title is checked against a solid header fill', () => {
    const r = appColorRoles(app({ header_text: { light: '#ffffff', dark: '#ffffff' } }, { header_style: 'colored', header_background: { color: '#fde047' } }))
    expect(r.warnings.some((w) => w.role === 'header_text' && w.against === 'header')).toBe(true)
    expect(appColorRoles(app({ header_text: 'auto' }, { header_style: 'colored', header_background: { color: '#fde047' } })).resolved.header_text!.light).toBe('#0f172a')
  })
})

describe('colour roles: presets and saved themes', () => {
  it('every preset produces valid roles without contrast warnings', () => {
    for (const p of COLOR_PRESETS) {
      const roles = p.build({ accent: ACCENT, secondary: SECONDARY })
      expect(colorRolesSchema.safeParse(roles).success, p.id).toBe(true)
      expect(appColorRoles(app(roles)).warnings, p.id).toEqual([])
    }
    expect(COLOR_PRESETS.find((p) => p.id === 'from_accent')!.build({ accent: null, secondary: null })).toEqual({})
    expect(Object.keys(COLOR_PRESETS.find((p) => p.id === 'from_accent')!.build({ accent: ACCENT, secondary: null })).length).toBeGreaterThan(10)
  })

  it('maps a saved workspace theme palette to roles with its light and dark values', () => {
    const roles = colorRolesFromTheme({
      light: { sidebar: '#0F172A', sidebarText: '#E2E8F0', sidebarActive: '#1E293B', surface: '#F8FAFC', cardBg: '#FFFFFF', surfaceBorder: '#E2E8F0', primary: '#2563EB', success: '#16A34A', warning: '#D97706', danger: '#DC2626', info: '#0284C7', rowHighlight: '#EFF6FF', rowHighlightStrong: '#DBEAFE', chart: ['#2563EB', 'rgb(1,2,3)', '#16A34A'] },
      dark: { sidebar: '#020617', surface: '#0B1120', primary: '#60A5FA', chart: ['#60A5FA'] },
    })
    expect(roles.nav_bg).toEqual({ light: '#0f172a', dark: '#020617' })
    expect(roles.nav_text).toBe('#e2e8f0')
    expect(roles.button_bg).toEqual({ light: '#2563eb', dark: '#60a5fa' })
    expect(roles.button_text).toBe('auto')
    expect(roles.chart).toEqual([{ light: '#2563eb', dark: '#60a5fa' }, '#16a34a'])
    expect(colorRolesSchema.safeParse(roles).success).toBe(true)
    expect(colorRolesFromTheme(null)).toEqual({})
  })

  it('every role key has a CSS hook in apps.css', async () => {
    const { readFileSync } = await import('node:fs')
    const css = readFileSync('components/apps/apps.css', 'utf8')
    for (const k of COLOR_ROLE_KEYS) expect(css, k).toContain(`--app-c-${k}`)
  })
})
