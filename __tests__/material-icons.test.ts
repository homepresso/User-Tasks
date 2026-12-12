/** Material Symbols beside lucide: values "material:<name>" or icon_set "material"; path data shipped with the app (no CDN). */
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MATERIAL_ICONS_URL, materialName, materialNames, searchMaterialIcons } from '@/lib/icons/material'
import { MATERIAL_ICON_COUNT } from '@/lib/icons/material-names.generated'
import { isKnownIcon } from '@/lib/apps/icon-names'
import { cardFieldSchema, promptFieldSchema, WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { IconOrColorValue } from '@/components/apps/widgets/data-widgets'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
const wrap = (el: React.ReactElement) => createElement(QueryClientProvider, { client: new QueryClient() }, el)
import { toCard } from '@/lib/services/app-card-sources'

describe('Material icon set', () => {
  it('names: prefixed anywhere, bare with icon_set material', () => {
    expect(materialName('material:emoji_events')).toBe('emoji_events')
    expect(materialName('school', 'material')).toBe('school')
    expect(materialName('school')).toBeNull()
    expect(materialName('material:Bad-Name')).toBeNull()
    expect(isKnownIcon('material:school')).toBe(true)
    expect(isKnownIcon('Trash2')).toBe(true)
  })
  it('the shipped file and the names list agree; Northwind achievement icons are there', async () => {
    const file = JSON.parse(readFileSync(`public${MATERIAL_ICONS_URL}`, 'utf8')) as { viewBox: string; icons: Record<string, string>; icons24: Record<string, string> }
    expect(Object.keys(file.icons).length + Object.keys(file.icons24).length).toBe(MATERIAL_ICON_COUNT)
    expect(file.viewBox).toBe('0 -960 960 960')
    const names = await materialNames()
    for (const n of ['school', 'emoji_events', 'local_fire_department', 'military_tech', 'workspace_premium', 'star', 'card_giftcard', 'star_border']) { expect(names.has(n)).toBe(true); expect(file.icons[n] ?? file.icons24[n]).toMatch(/^[Mm]/) }
    expect(readFileSync('public/icons/LICENSE-material-symbols.txt', 'utf8')).toMatch(/Apache License/)
  })
  it('search: prefix first', async () => {
    const hits = await searchMaterialIcons('emoji_ev')
    expect(hits[0]).toBe('emoji_events')
    expect((await searchMaterialIcons('')).slice(0, 2)).toEqual(['emoji_events', 'school'])
  })
  it('prompt icon fields, field formats icon / color', () => {
    expect(promptFieldSchema.parse({ name: 'icon', label: 'Icon', kind: 'icon', icon_set: 'material' }).icon_set).toBe('material')
    expect(cardFieldSchema.parse({ key: 'icon', format: 'icon', icon_set: 'material' }).format).toBe('icon')
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.safeParse({ formats: { colour: { format: 'color' }, icon: { format: 'icon', icon_set: 'material' } } }).success).toBe(true)
  })
  it('renders a swatch and an icon (the Material path loads on demand)', () => {
    expect(renderToStaticMarkup(createElement(IconOrColorValue, { raw: '#4fc3f7', format: { format: 'color' }, label: 'Colour' }))).toMatch(/data-color-swatch="#4fc3f7".*#4FC3F7/)
    expect(renderToStaticMarkup(wrap(createElement(IconOrColorValue, { raw: 'school', format: { format: 'icon', icon_set: 'material' }, label: 'Icon' })))).toMatch(/data-material-icon="school"/)
  })
  it('card fields carry the icon / swatch kind', () => {
    const c = WIDGET_CONFIG_SCHEMAS.card_view.parse({ template: { title: 'name', fields: [{ key: 'icon', format: 'icon', icon_set: 'material' }, { key: 'color', format: 'color' }] } })
    const card = toCard({ name: 'First class', icon: 'school', color: '#4FC3F7' }, '1', c)
    expect(card.fields).toEqual([expect.objectContaining({ value: 'school', kind: 'icon', set: 'material' }), expect.objectContaining({ value: '#4FC3F7', kind: 'color' })])
  })
})
