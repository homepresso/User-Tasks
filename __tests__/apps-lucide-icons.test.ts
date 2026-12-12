import { describe, expect, it } from 'vitest'
import { compileAppSpec } from '@/lib/apps/spec'
import { BUILTIN_ICON_NAMES, canonicalIcon, isKnownIcon, lucideIconKey, lucideIcons, searchIcons, similarIcons } from '@/lib/apps/icon-names'
import { LUCIDE_ICONS_PACKED, LUCIDE_VERSION } from '@/lib/apps/lucide-icon-names.generated'
import { lucideIconEntries, render } from '../scripts/lucide-icon-names.mjs'
import dynamicIconImports from 'lucide-react/dynamicIconImports'
import lucidePkg from 'lucide-react/package.json'

describe('any lucide icon by name (GAPS 59)', () => {
  it('the generated list matches the installed lucide-react (run node scripts/lucide-icon-names.mjs after an upgrade)', () => {
    expect(LUCIDE_VERSION).toBe(lucidePkg.version)
    const fresh = render(lucideIconEntries(process.cwd()), lucidePkg.version) as string
    expect(fresh).toContain(JSON.stringify(LUCIDE_ICONS_PACKED))
  })

  it('every name maps to a key lucide-react/dynamic can load', () => {
    const keys = new Set(Object.keys(dynamicIconImports))
    const bad = [...lucideIcons()].filter(([, key]) => !keys.has(key))
    expect(bad).toEqual([])
    expect(lucideIcons().size).toBeGreaterThan(1500)
  })

  it('common action icons are accepted and resolve to their lucide module', () => {
    for (const name of ['Trash', 'Trash2', 'RotateCcw', 'Undo', 'Undo2', 'UserX', 'UserMinus', 'Archive', 'Ban', 'Eraser', 'Check', 'X']) expect(isKnownIcon(name), name).toBe(true)
    expect(lucideIconKey('Trash2')).toBe('trash')
    expect(lucideIconKey('RotateCcw')).toBe('rotate-ccw')
    expect(lucideIconKey('Grid2x2')).toBeNull() // built in: drawn statically
    expect(lucideIconKey('NotAnIcon')).toBeNull()
  })

  it('built-in names stay exact; case and kebab spellings are corrected', () => {
    for (const n of BUILTIN_ICON_NAMES) expect(isKnownIcon(n)).toBe(true)
    expect(isKnownIcon('trash2')).toBe(false)
    expect(canonicalIcon('trash-2')).toBe('Trash2')
    expect(canonicalIcon('rotate-ccw')).toBe('RotateCcw')
    expect(canonicalIcon('house')).toBe('House')
  })

  it('suggestions and search reach beyond the built-in set', () => {
    expect(similarIcons('Trashcan')).toContain('Trash')
    const found = searchIcons('trash')
    expect(found).toContain('Trash2')
    expect(searchIcons('')).toEqual([...BUILTIN_ICON_NAMES].slice(0, 96))
    expect(searchIcons('zzzzqq')).toEqual([])
  })

  it('the spec accepts lucide icons anywhere an icon goes, including value icon maps', () => {
    const ok = compileAppSpec({ app: { name: 'People', icon: 'UserX' }, pages: [{ title: 'Users', icon: 'Users', widgets: [
      { type: 'metric', title: 'Deleted', config: { icon: 'Trash2' } },
      { type: 'metric', title: 'Restored', config: { icon: 'RotateCcw' } },
    ] }] }, null)
    if (!ok.ok) expect(ok.errors).toEqual([])
    const bad = compileAppSpec({ app: { name: 'People' }, pages: [{ title: 'Users', icon: 'Trash3' }] }, null)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors.join('\n')).toMatch(/"Trash3" is not an icon.*Trash/)
  })
})

describe('drawing lucide icons', () => {
  it('built-in names draw their static component; other lucide names a cached on-demand one; unknown names the grid', async () => {
    const { appIcon, APP_ICONS } = await import('@/components/apps/app-icon')
    const { LayoutGrid } = await import('lucide-react')
    expect(appIcon('Plus')).toBe(APP_ICONS.Plus)
    const trash = appIcon('Trash2')
    expect(trash).not.toBe(LayoutGrid)
    expect(appIcon('Trash')).toBe(trash) // same lucide module, one component
    expect(appIcon('Nope')).toBe(LayoutGrid)
  })
})
