/**
 * The UserTasks preset (the website look) and the page-background features it
 * introduced: a grid texture beside dots, texture strength, a fade below the
 * page header and up to three canvas glows (lib/theme/schema.ts → to-css.ts),
 * with the text held to its contrast targets on them (legibility / contrast).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { contrastRatio } from '@/lib/theme/colors'
import { checkFormAccessibility } from '@/lib/forms/accessibility'
import { normalizeFormDefinition } from '@/lib/forms/definition'
import { checkThemeContrast, blockingContrastIssues } from '@/lib/theme/contrast'
import { canvasBackgrounds, legiblePalette, topbarInputBackground } from '@/lib/theme/legibility'
import { CANVAS_FADE_DEFAULT, CANVAS_GLOW_DEFAULTS, CANVAS_TEXTURE_DEFAULT, THEME_TEMPLATES, USERTASKS_GRID_PRESET_ID, USERTASKS_SITE_PRESET_ID, DEFAULT_THEME_PRESET_ID, defaultWorkspaceTheme, presetToWorkspaceTheme } from '@/lib/theme/presets'
import { PLATFORM_DEFAULT_THEME_ID } from '@/lib/themes'
import { WorkspaceThemeSchema, type WorkspaceTheme } from '@/lib/theme/schema'
import { backgroundLayers, cacheableVars, canvasLayers, sharedVars, themeStylesheet, themeVars } from '@/lib/theme/to-css'
import { themeReference, themeSettingKeys } from '@/lib/theme/reference'

const site = () => presetToWorkspaceTheme(USERTASKS_SITE_PRESET_ID)!
const valid = (value: unknown) => WorkspaceThemeSchema.safeParse(value).success
function withCanvas(canvas: unknown): unknown {
  const theme = defaultWorkspaceTheme() as unknown as { chrome: { canvas: unknown } }
  theme.chrome.canvas = canvas
  return theme
}
const GLOW = { color: '#E8B266', opacity: 0.2, x: 40, y: 72, width: 576, height: 300 }
const GRID = { pattern: 'grid', color: '#8A919D', opacity: 0.16, size: 44 }

describe('UserTasks preset', () => {
  it('is the first template, in its own category, and parses', () => {
    expect(THEME_TEMPLATES[0]).toMatchObject({ id: 'usertasks-site', name: 'UserTasks', category: 'UserTasks' })
    expect(valid(site())).toBe(true)
    expect(site().meta).toMatchObject({ name: 'UserTasks', basePreset: 'usertasks-site', mode: 'light' })
  })

  it('is the default theme for new workspaces (and the platform fallback)', () => {
    expect(DEFAULT_THEME_PRESET_ID).toBe(PLATFORM_DEFAULT_THEME_ID)
    expect(DEFAULT_THEME_PRESET_ID).toBe(USERTASKS_SITE_PRESET_ID)
    expect(defaultWorkspaceTheme().meta.basePreset).toBe('usertasks-site')
  })

  it('uses the website tokens: amber primary with ink text, near-black sidebar, site surfaces, Inter', () => {
    const t = site()
    expect(t.colors.light).toMatchObject({ primary: '#E8B266', primaryHover: '#F2C988', onPrimary: '#0B0E13', sidebar: '#0B0E13', surface: '#F6F7F9', cardBg: '#FFFFFF', cardText: '#0B0E13' })
    expect(t.colors.dark).toMatchObject({ primary: '#E8B266', surface: '#0B0E13', cardBg: '#12161D', cardText: '#ECEEF1' })
    expect(t.typography.sans).toEqual({ source: 'google', family: 'Inter' })
    expect(t.typography.display).toEqual({ source: 'google', family: 'Inter' })
    expect(t.typography.headingFont).toBe('sans')
  })

  it('carries the hero splash: two glows and a faded 44px grid', () => {
    const { canvas } = site().chrome
    expect(canvas.glows).toHaveLength(2)
    expect(canvas.texture).toMatchObject({ pattern: 'grid', size: 44, fade: { width: 80, height: 440 } })
  })

  it.each(['light', 'dark'] as const)('passes every contrast pair in %s mode, splash included', (mode) => {
    const t = site()
    const forced: WorkspaceTheme = { ...t, meta: { ...t.meta, mode } }
    expect(checkThemeContrast(forced)).toEqual([])
    // Ships legible: the render-time pass leaves both palettes as stored.
    expect(legiblePalette(t.colors[mode], t.chrome)).toEqual(t.colors[mode])
  })

  it('checks text on the glow peaks and grid lines (and finds none below target)', () => {
    const t = site()
    expect(canvasBackgrounds(t.colors.light, t.chrome).length).toBe(2 + 3) // 2 peaks + lines on the surface and both peaks
  })
})

describe('canvas schema', () => {
  it('accepts grid textures, opacity, a fade and up to three glows', () => {
    expect(valid(withCanvas({ texture: GRID }))).toBe(true)
    expect(valid(withCanvas({ texture: { ...GRID, fade: { width: 80, height: 440 } }, glows: [GLOW, GLOW, GLOW] }))).toBe(true)
    expect(valid(withCanvas({ texture: { pattern: 'dots', color: 'rgba(27,25,22,0.045)', size: 28 } }))).toBe(true)
    expect(valid(withCanvas({}))).toBe(true)
  })

  it('rejects out-of-range and unknown values', () => {
    expect(valid(withCanvas({ glows: [GLOW, GLOW, GLOW, GLOW] }))).toBe(false)
    expect(valid(withCanvas({ glows: [{ ...GLOW, opacity: 0.6 }] }))).toBe(false) // a glow can't drown the text
    expect(valid(withCanvas({ glows: [{ ...GLOW, x: 120 }] }))).toBe(false)
    expect(valid(withCanvas({ glows: [{ ...GLOW, y: -10 }] }))).toBe(false)
    expect(valid(withCanvas({ glows: [{ ...GLOW, width: 10 }] }))).toBe(false)
    expect(valid(withCanvas({ glows: [{ ...GLOW, blur: 4 }] }))).toBe(false)
    expect(valid(withCanvas({ texture: { ...GRID, pattern: 'stripes' } }))).toBe(false)
    expect(valid(withCanvas({ texture: { ...GRID, opacity: 0 } }))).toBe(false)
    expect(valid(withCanvas({ texture: { ...GRID, size: 200 } }))).toBe(false)
    expect(valid(withCanvas({ texture: { ...GRID, fade: { width: 80, height: 40 } } }))).toBe(false)
    expect(valid(withCanvas({ texture: { ...GRID, fade: { width: 80, height: 440, mask: 'url(x)' } } }))).toBe(false)
    expect(valid(withCanvas({ image: 'url(https://evil.example/x.png)' }))).toBe(false)
  })

  it('rejects CSS injection through glow and grid colours', () => {
    for (const color of ['red', 'var(--x)', '#000);background:url(x)', '#fff</style><script>alert(1)</script>', 'url(javascript:alert(1))', 'rgba(0,0,0,.2);}*{display:none']) {
      expect(valid(withCanvas({ glows: [{ ...GLOW, color }] })), color).toBe(false)
      expect(valid(withCanvas({ texture: { ...GRID, color } })), color).toBe(false)
    }
  })

  it('keeps the sidebar and top bar textures to dots / grid without a fade', () => {
    const theme = defaultWorkspaceTheme()
    theme.chrome.sidebar = { ...theme.chrome.sidebar, style: 'texture', texture: { pattern: 'grid', color: '#FFFFFF', size: 24, opacity: 0.1 } }
    expect(valid(theme)).toBe(true)
    ;(theme.chrome.sidebar.texture as Record<string, unknown>).fade = { width: 80, height: 440 }
    expect(valid(theme)).toBe(false)
  })
})

describe('canvas CSS', () => {
  it('emits glows, then the fade, then the grid, scrolled with the page', () => {
    const out = canvasLayers({ glows: [GLOW], texture: { pattern: 'grid', color: '#8A919D', opacity: 0.16, size: 44, fade: { width: 80, height: 440 } } })
    expect(out.image).toBe([
      'radial-gradient(ellipse 576px 300px at 40% 72px, rgba(232,178,102,0.2), transparent)',
      'radial-gradient(ellipse 80% 440px at 50% 0, transparent 35%, var(--theme-surface) 100%)',
      'linear-gradient(to right, rgba(138,145,157,0.16) 1px, transparent 1px)',
      'linear-gradient(to bottom, rgba(138,145,157,0.16) 1px, transparent 1px)',
    ].join(', '))
    expect(out.size).toBe('auto, auto, 44px 44px, 44px 44px')
    expect(out.attachment).toBe('local')
  })

  it('multiplies a translucent colour by the strength', () => {
    expect(canvasLayers({ glows: [{ ...GLOW, color: 'rgba(139,124,246,0.5)', opacity: 0.2 }] }).image).toContain('rgba(139,124,246,0.1)')
    expect(canvasLayers({ glows: [{ ...GLOW, color: 'hsl(0, 0%, 100%)', opacity: 0.1 }] }).image).toContain('rgba(255,255,255,0.1)')
  })

  it('keeps the dot texture output exactly as before (and a dots canvas is not a splash)', () => {
    const dots = { pattern: 'dots' as const, color: 'rgba(27,25,22,0.045)', size: 28 }
    expect(canvasLayers({ texture: dots })).toEqual({ image: 'radial-gradient(circle at 1px 1px, rgba(27,25,22,0.045) 1px, transparent 0)', size: '28px 28px', attachment: 'scroll' })
    expect(backgroundLayers('texture', { angle: 135, stops: [{ color: '#000000', at: 0 }, { color: '#111111', at: 100 }] }, { ...dots, color: '#FFFFFF' })).toEqual({
      image: 'radial-gradient(circle at 1px 1px, #FFFFFF 1px, transparent 0), linear-gradient(135deg, #000000 0%, #111111 100%)',
      size: '28px 28px, auto',
    })
    expect(canvasLayers({})).toEqual({ image: 'none', size: 'auto', attachment: 'scroll' })
  })

  it('draws a grid texture on the sidebar too', () => {
    expect(backgroundLayers('texture', undefined, { pattern: 'grid', color: '#FFFFFF', size: 24, opacity: 0.1 }).image)
      .toBe('linear-gradient(to right, rgba(255,255,255,0.1) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.1) 1px, transparent 1px)')
  })

  it('puts the splash in the stylesheet (scrolling with the page) and nothing fixed or animated', () => {
    const css = themeStylesheet(site())
    expect(css).toContain('--theme-canvas-attachment:local')
    expect(css).toContain('radial-gradient(ellipse 576px 300px at 40% 72px, rgba(232,178,102,0.22), transparent)')
    expect(css).not.toMatch(/fixed|animation|url\(/)
    // The same value in both modes: the fade resolves to each palette's own surface.
    expect(themeVars(site(), 'dark')['--theme-canvas-image']).toBe(themeVars(site(), 'light')['--theme-canvas-image'])
  })

  it('leaves the splash out of the cache used by pages outside the app', () => {
    const cached = cacheableVars(site(), 'light')
    expect(Object.keys(cached).some((k) => k.startsWith('--theme-canvas'))).toBe(false)
    const dots = defaultWorkspaceTheme()
    dots.chrome.canvas = { texture: { pattern: 'dots', color: 'rgba(27,25,22,0.045)', size: 28 } }
    expect(cacheableVars(dots, 'light')['--theme-canvas-image']).toContain('radial-gradient')
  })

  it('changes nothing for themes without a splash', () => {
    for (const t of THEME_TEMPLATES.filter((x) => x.id !== USERTASKS_SITE_PRESET_ID && x.id !== USERTASKS_GRID_PRESET_ID)) {
      const theme = presetToWorkspaceTheme(t.id)!
      const vars = sharedVars(theme)
      expect(vars['--theme-canvas-image'], t.id).toBe('none')
      expect(vars['--theme-canvas-attachment'], t.id).toBeUndefined()
      expect(canvasBackgrounds(theme.colors.light, theme.chrome), t.id).toEqual([])
      expect(legiblePalette(theme.colors.light, theme.chrome), t.id).toEqual(theme.colors.light)
      expect(legiblePalette(theme.colors.dark, theme.chrome), t.id).toEqual(theme.colors.dark)
    }
  })
})

describe('contrast on the splash', () => {
  it('flags and fixes text a strong glow would hide', () => {
    const theme = defaultWorkspaceTheme()
    theme.meta.mode = 'light'
    theme.colors.light.mutedText = '#8A8A8A'
    theme.colors.light.surface = '#FFFFFF'
    theme.chrome.canvas = { glows: [{ color: '#202020', opacity: 0.4, x: 50, y: 80, width: 400, height: 200 }] }
    const issues = checkThemeContrast(theme).filter((i) => i.pair.endsWith('/canvas glow'))
    expect(issues.map((i) => i.pair)).toContain('mutedText/canvas glow')
    // The render-time pass raises the muted text until it reads on the glow peak.
    const fixed = { ...theme, colors: { ...theme.colors, light: legiblePalette(theme.colors.light, theme.chrome) } }
    expect(checkThemeContrast(fixed).filter((i) => i.pair.endsWith('/canvas glow'))).toEqual([])
    expect(blockingContrastIssues(fixed)).toEqual([])
  })
})

describe('designer defaults and the Agent reference', () => {
  it('designer defaults validate and pass contrast on every built-in palette, both modes', () => {
    for (const t of THEME_TEMPLATES) {
      const theme = presetToWorkspaceTheme(t.id)!
      theme.meta.mode = 'auto'
      theme.chrome.canvas = { texture: { ...CANVAS_TEXTURE_DEFAULT, fade: { ...CANVAS_FADE_DEFAULT } }, glows: CANVAS_GLOW_DEFAULTS.map((g) => ({ ...g })) }
      expect(valid(theme), t.id).toBe(true)
      expect(checkThemeContrast(theme).filter((i) => i.pair.includes('canvas')), t.id).toEqual([])
    }
  })

  it('documents the new settings', () => {
    const keys = themeSettingKeys('workspace')
    for (const key of ['chrome.canvas.texture.pattern', 'chrome.canvas.texture.opacity', 'chrome.canvas.texture.fade.width', 'chrome.canvas.texture.fade.height']) {
      expect(keys, key).toContain(key)
    }
    expect(keys.some((k) => k.startsWith('chrome.canvas.glows'))).toBe(true)
    const ref = themeReference('workspace') as { page_background: string; presets: Array<{ id: string }> }
    expect(ref.page_background).toMatch(/glows/)
    expect(ref.presets[0].id).toBe('usertasks-site')
  })
})

describe('coloured top bar (chrome.topbar.edge, top-bar tokens)', () => {
  const read = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')

  it('the UserTasks bar is the website header: near-black in both modes with the amber-to-violet line', () => {
    const t = site()
    expect(t.colors.light).toMatchObject({ topbar: '#0B0E13', topbarText: '#ECEEF1' })
    expect(t.colors.dark).toMatchObject({ topbar: '#0B0E13', topbarText: '#ECEEF1' })
    // One piece with the sidebar: the bar is the sidebar gradient's top colour.
    expect(t.chrome.sidebar.gradient!.stops[0].color).toBe(t.colors.light.topbar)
    expect(t.chrome.topbar.edge).toEqual({ color: '#E8B266', color2: '#8B7CF6', opacity: 0.7, fade: true })
    for (const mode of ['light', 'dark'] as const) {
      const v = themeVars(t, mode)
      expect(v['--theme-topbar-edge']).toBe('linear-gradient(90deg, transparent, rgba(232,178,102,0.7) 30%, rgba(139,124,246,0.7) 70%, transparent)')
      // Amber focus rings and active states on the bar, AA text and placeholder in its search field.
      expect(v['--theme-topbar-focus-ring']).toBe('#E8B266')
      expect(v['--theme-topbar-primary-text']).toBe('#E8B266')
      const field = topbarInputBackground(t.colors[mode])
      expect(contrastRatio(v['--theme-topbar-muted'], `rgb(${field.r},${field.g},${field.b})`)!).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('edge: validated, emitted as one line or a two-colour fade, none without it', () => {
    const withEdge = (edge: unknown) => { const t = defaultWorkspaceTheme() as any; t.chrome.topbar.edge = edge; return t }
    expect(valid(withEdge({ color: '#E8B266', opacity: 0.5, fade: false }))).toBe(true)
    expect(valid(withEdge({ color: '#E8B266', color2: '#8B7CF6', opacity: 1, width: 3, fade: true }))).toBe(true)
    expect(valid(withEdge({ color: '#E8B266', opacity: 0.05, fade: true }))).toBe(false)
    expect(valid(withEdge({ color: '#E8B266', opacity: 0.5, width: 4, fade: true }))).toBe(false)
    expect(valid(withEdge({ color: 'url(x)', opacity: 0.5, fade: true }))).toBe(false)
    expect(valid(withEdge({ color: '#E8B266', opacity: 0.5, fade: true, glow: true }))).toBe(false)
    const solid = withEdge({ color: '#0F766E', opacity: 1, width: 2, fade: false }) as WorkspaceTheme
    expect(sharedVars(solid)).toMatchObject({ '--theme-topbar-edge': 'linear-gradient(90deg, #0F766E, #0F766E)', '--theme-topbar-edge-width': '2px' })
    expect(sharedVars(presetToWorkspaceTheme('basecamp')!)).toMatchObject({ '--theme-topbar-edge': 'none', '--theme-topbar-edge-width': '1px' })
    // Drawn by the app's top bar (and the loading shell's), not by the phone tab bar.
    expect(read('app/globals.css')).toMatch(/\.themed-topbar-edge::after \{[^}]*background-image: var\(--theme-topbar-edge, none\)/)
    expect(read('components/layout/topbar.tsx')).toContain('themed-topbar themed-topbar-edge')
    expect(read('components/layout/mobile-nav.tsx')).not.toContain('themed-topbar-edge')
    const ref = themeReference('workspace') as { top_bar: string }
    expect(ref.top_bar).toMatch(/chrome\.topbar\.edge/)
  })

  it('inside the bar, focus rings and brand text are re-pointed to the bar-legible tokens', () => {
    const css = read('app/globals.css')
    const bar = css.slice(css.indexOf('.themed-topbar {\n  background-color'), css.indexOf('}', css.indexOf('.themed-topbar {\n  background-color')))
    expect(bar).toContain('--theme-focus-ring: var(--theme-topbar-focus-ring')
    expect(bar).toContain('--theme-primary-text: var(--theme-topbar-primary-text')
    expect(bar).toContain('--theme-accent-text: var(--theme-topbar-accent-text')
  })

  it('every template keeps the bar readable: text and search field AA, focus ring 3:1, brand text AA', () => {
    const pairs = ['topbarText/topbar', 'topbarMuted/topbar', 'topbarText/topbarInput', 'topbarMuted/topbarInput', 'topbarFocusRing/topbar', 'topbarPrimaryText/topbar', 'topbarAccentText/topbar']
    const failures: string[] = []
    for (const { id } of THEME_TEMPLATES) {
      const t = presetToWorkspaceTheme(id)!
      for (const mode of ['light', 'dark'] as const) {
        for (const i of checkThemeContrast({ ...t, meta: { ...t.meta, mode } })) if (pairs.includes(i.pair)) failures.push(`${id} ${mode} ${i.pair} ${i.ratio}`)
      }
    }
    expect(failures).toEqual([])
  })
})

describe('sidebar pattern background (chrome.sidebar.splash)', () => {
  const withSplash = (splash: unknown) => { const t = presetToWorkspaceTheme('basecamp') as any; t.chrome.sidebar.splash = splash; return t }
  const GRID_FADE = { pattern: 'grid', color: '#8A919D', opacity: 0.16, size: 32, fade: { width: 100, height: 560 } }
  const AMBER = { color: '#E8B266', opacity: 0.18, x: 18, y: 56, width: 260, height: 220 }

  it('validates: dots / grid / diagonal, fade, at most two glows, glow strength capped', () => {
    for (const pattern of ['dots', 'grid', 'diagonal']) expect(valid(withSplash({ texture: { ...GRID_FADE, pattern } }))).toBe(true)
    expect(valid(withSplash({ glows: [AMBER, { ...AMBER, color: '#8B7CF6' }] }))).toBe(true)
    expect(valid(withSplash({}))).toBe(true)
    expect(valid(withSplash({ glows: [AMBER, AMBER, AMBER] }))).toBe(false)
    expect(valid(withSplash({ glows: [{ ...AMBER, opacity: 0.5 }] }))).toBe(false)
    expect(valid(withSplash({ texture: { ...GRID_FADE, pattern: 'waves' } }))).toBe(false)
    expect(valid(withSplash({ texture: { ...GRID_FADE, color: 'url(x)' } }))).toBe(false)
    expect(valid(withSplash({ texture: GRID_FADE, extra: 1 }))).toBe(false)
  })

  it('emits glow, pattern, size and fade-mask variables and the ::before / ::after rules', () => {
    const t = withSplash({ texture: GRID_FADE, glows: [AMBER] }) as WorkspaceTheme
    expect(sharedVars(t)).toMatchObject({
      '--theme-sidebar-glow-image': 'radial-gradient(ellipse 260px 220px at 18% 56px, rgba(232,178,102,0.18), transparent)',
      '--theme-sidebar-pattern-image': 'linear-gradient(to right, rgba(138,145,157,0.16) 1px, transparent 1px), linear-gradient(to bottom, rgba(138,145,157,0.16) 1px, transparent 1px)',
      '--theme-sidebar-pattern-size': '32px 32px, 32px 32px',
      '--theme-sidebar-pattern-mask': 'radial-gradient(ellipse 100% 560px at 50% 0, #000 35%, transparent 100%)',
    })
    const css = themeStylesheet(t)
    expect(css).toContain(':root .premium-sidebar{isolation:isolate}')
    expect(css).toContain(':root .premium-sidebar::after{background-image:var(--theme-sidebar-pattern-image)')
    // Scoped previews (the theme designer) get the rules too.
    expect(themeStylesheet(t, { scope: '.theme-preview' })).toContain('.theme-preview .premium-sidebar::before{background-image:var(--theme-sidebar-glow-image)}')
    // Diagonal lines; no fade → no mask.
    expect(sharedVars(withSplash({ texture: { pattern: 'diagonal', color: '#FFFFFF', opacity: 0.1, size: 12 } }) as WorkspaceTheme)).toMatchObject({
      '--theme-sidebar-pattern-image': 'repeating-linear-gradient(135deg, rgba(255,255,255,0.1) 0 1px, transparent 1px 12px)',
      '--theme-sidebar-pattern-mask': 'none', '--theme-sidebar-glow-image': 'none',
    })
  })

  it('themes without it are unchanged: no variables, no rules', () => {
    for (const { id } of THEME_TEMPLATES.filter((x) => x.id !== 'usertasks-grid')) {
      const t = presetToWorkspaceTheme(id)!
      expect(t.chrome.sidebar.splash, id).toBeUndefined()
      const css = themeStylesheet(t)
      expect(css, id).not.toMatch(/--theme-sidebar-(glow|pattern)-|premium-sidebar::/)
    }
    expect(themeStylesheet(withSplash({}) as WorkspaceTheme)).toBe(themeStylesheet(presetToWorkspaceTheme('basecamp')!))
  })

  it('holds sidebar text, muted text and the active item to AA on the glows and pattern', () => {
    // A strong light glow on a dark sidebar: the text is raised when drawn, and the check reports the stored colours.
    const t = withSplash({ glows: [{ color: '#FFFFFF', opacity: 0.2, x: 50, y: 40, width: 300, height: 300 }] }) as WorkspaceTheme
    t.meta.mode = 'light'
    t.colors.light.sidebarText = '#9A968C'
    const issues = checkThemeContrast(t)
    expect(issues.some((i) => i.pair === 'sidebarText/sidebar pattern')).toBe(true)
    const fixed = legiblePalette(t.colors.light, t.chrome)
    expect(checkThemeContrast({ ...t, colors: { ...t.colors, light: fixed } }).filter((i) => i.pair.includes('sidebar pattern') || i.pair.includes('on pattern'))).toEqual([])
  })

  it('UserTasks Grid: next to UserTasks, the hero on the sidebar, passes every theme and form check in both modes', () => {
    expect(THEME_TEMPLATES[1]).toMatchObject({ id: USERTASKS_GRID_PRESET_ID, name: 'UserTasks Grid', category: 'UserTasks' })
    const grid = presetToWorkspaceTheme(USERTASKS_GRID_PRESET_ID)!
    const base = site()
    expect(valid(grid)).toBe(true)
    expect(grid.meta).toMatchObject({ name: 'UserTasks Grid', basePreset: 'usertasks-grid', mode: 'light' })
    expect(grid.chrome.sidebar.splash).toMatchObject({ texture: { pattern: 'grid', fade: { width: 100, height: 560 } }, glows: [{ color: '#E8B266' }, { color: '#8B7CF6' }] })
    // Otherwise the UserTasks theme: top bar, page splash, typography, the same palettes but the active label.
    expect(grid.chrome.topbar).toEqual(base.chrome.topbar)
    expect(grid.chrome.canvas).toEqual(base.chrome.canvas)
    expect(grid.typography).toEqual(base.typography)
    expect({ ...grid.colors.light, sidebarAccent: '' }).toEqual({ ...base.colors.light, sidebarAccent: '' })
    expect(checkThemeContrast({ ...grid, meta: { ...grid.meta, mode: 'auto' } })).toEqual([])
    for (const mode of ['light', 'dark'] as const) {
      const findings = checkFormAccessibility(normalizeFormDefinition({ fields: [
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'tags', label: 'Tags', type: 'multi_choice', options: ['a', 'b'] },
      ] } as any), { theme: { light: grid.colors.light, dark: grid.colors.dark }, modes: [mode] }).findings
      expect(findings.filter((f) => f.rule.startsWith('contrast') || f.rule === 'color-only-state'), mode).toEqual([])
    }
    // The default stays UserTasks.
    expect(DEFAULT_THEME_PRESET_ID).toBe(USERTASKS_SITE_PRESET_ID)
  })
})
