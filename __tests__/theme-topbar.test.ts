/**
 * B4: the top bar's contents follow the top bar colours (not the card's),
 * and the theme can set the top bar's font, size and weight (optional theme
 * JSON, no migration). Contrast covers the muted top bar text.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { WorkspaceThemeSchema } from '@/lib/theme/schema'
import { defaultWorkspaceTheme, THEME_TEMPLATES, presetToWorkspaceTheme } from '@/lib/theme/presets'
import { paletteContrastChecks } from '@/lib/theme/contrast'
import { sharedVars, themeStylesheet } from '@/lib/theme/to-css'

const root = path.resolve(__dirname, '..')
const read = (f: string) => readFileSync(path.join(root, f), 'utf8')

describe('top bar text in the theme', () => {
  it('is optional: stored themes parse unchanged, a theme with it parses too', () => {
    const base = defaultWorkspaceTheme()
    expect(WorkspaceThemeSchema.safeParse(base).success).toBe(true)
    const withText = { ...base, chrome: { ...base.chrome, topbar: { ...base.chrome.topbar, text: { font: 'display', size: 15, weight: 600 } } } }
    expect(WorkspaceThemeSchema.safeParse(withText).success).toBe(true)
    for (const bad of [{ size: 30 }, { weight: 450 }, { font: 'comic' }, { color: 'red' }]) {
      const t = { ...base, chrome: { ...base.chrome, topbar: { ...base.chrome.topbar, text: bad } } }
      expect(WorkspaceThemeSchema.safeParse(t).success, JSON.stringify(bad)).toBe(false)
    }
    for (const t of THEME_TEMPLATES) expect(WorkspaceThemeSchema.safeParse(presetToWorkspaceTheme(t.id)).success, t.id).toBe(true)
  })

  it('emits top bar font variables only when the theme sets them', () => {
    const base = defaultWorkspaceTheme()
    expect(Object.keys(sharedVars(base)).some((k) => k.startsWith('--theme-topbar-font'))).toBe(false)
    const vars = sharedVars({ ...base, chrome: { ...base.chrome, topbar: { ...base.chrome.topbar, text: { font: 'display', size: 15, weight: 600 } } } })
    expect(vars['--theme-topbar-font']).toBe('var(--theme-font-display)')
    expect(vars['--theme-topbar-font-size']).toBe('15px')
    expect(vars['--theme-topbar-font-weight']).toBe('600')
    expect(themeStylesheet({ ...base, chrome: { ...base.chrome, topbar: { ...base.chrome.topbar, text: { size: 14 } } } })).toContain('--theme-topbar-font-size:14px')
  })
})

describe('top bar contents read the top bar tokens', () => {
  const css = read('app/globals.css')
  const block = (() => {
    const i = css.indexOf('--theme-card-text: var(--theme-topbar-text);')
    return css.slice(css.lastIndexOf('.themed-topbar {', i), css.indexOf('}', i))
  })()

  it('re-points the card / input tokens inside .themed-topbar (the utilities are inlined to them)', () => {
    expect(block).toContain('--theme-muted-text: var(--theme-topbar-muted);')
    expect(block).toContain('--theme-card-bg: var(--theme-topbar);')
    expect(block).toMatch(/--theme-input-bg: color-mix\(in srgb, var\(--theme-topbar-text\) \d+%, var\(--theme-topbar\)\);/)
    expect(block).toMatch(/--theme-input-border: color-mix\(in srgb, var\(--theme-topbar-text\)/)
    expect(block).toMatch(/--theme-surface-border: color-mix\(in srgb, var\(--theme-topbar-text\)/)
    expect(block).toContain('font-family: var(--theme-topbar-font, inherit);')
    // The derived design-system tokens are re-derived in the bar.
    expect(css).toContain(':root, [data-form-theme], [data-ds-scope], .themed-topbar {')
    expect(css).toMatch(/\.themed-topbar \[data-topbar-breadcrumbs\] ol,\s*\.themed-topbar \[data-command-trigger\] \{\s*font-size: var\(--theme-topbar-font-size, 0\.8125rem\)/)
  })

  it('the top bar has no hard card-colour classes of its own', () => {
    const header = read('components/layout/topbar.tsx').match(/<header className="([^"]+)"/)?.[1] ?? ''
    expect(header).toContain('themed-topbar')
    expect(header).not.toMatch(/border-border|bg-panel|text-fg/)
  })
})

describe('contrast', () => {
  it('flags muted top bar text that does not read on the bar', () => {
    const p = defaultWorkspaceTheme().colors.light
    const ok = paletteContrastChecks(p).find((c) => c.pair === 'topbarMuted/topbar')
    expect(ok?.ok).toBe(true)
    // A near-invisible bar text: both pairs flagged.
    const bad = paletteContrastChecks({ ...p, topbar: '#FFFFFF', topbarText: '#F4F4F4' })
    expect(bad.find((c) => c.pair === 'topbarText/topbar')?.ok).toBe(false)
  })
})
