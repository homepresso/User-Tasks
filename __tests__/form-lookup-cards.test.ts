/**
 * Forms: a lookup field shown as cards (display: "cards") reuses the lookup's
 * source and authorisation; the whole card picks (radio / checkbox) or the
 * cards are display only.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { lookupItemFields, lookupMinChars, lookupTableColumns, normalizeLookupConfig } from '@/lib/forms/lookup'
import { LookupCardsView } from '@/components/forms/lookup-field'

describe('lookup display: cards', () => {
  it('normalises the card settings and keeps old configs unchanged', () => {
    const c = normalizeLookupConfig({ source: 'table', table_id: 't1', display_columns: ['name'], display: 'cards', cards: { image: 'photo', image_style: 'avatar', badge: 'status', fields: ['city', 'price', 'bad key!'], columns: 3, select: false, junk: 1 } })
    expect(c.display).toBe('cards')
    expect(c.cards).toEqual({ image: 'photo', image_style: 'avatar', badge: 'status', fields: ['city', 'price'], columns: 3, select: false })
    expect(normalizeLookupConfig({ source: 'table', table_id: 't1', display: 'list' }).display).toBeUndefined()
    expect(normalizeLookupConfig({ source: 'table', table_id: 't1', cards: { image: 'x' } }).cards).toBeUndefined()
  })

  it('loads without typing and returns the card fields (only those) from the source', () => {
    const c = normalizeLookupConfig({ source: 'table', table_id: 't1', display_columns: ['name'], min_chars: 3, display: 'cards', cards: { image: 'photo', badge: 'status', fields: ['city'] } })
    expect(lookupMinChars(c)).toBe(0)
    expect(lookupMinChars(normalizeLookupConfig({ source: 'table', min_chars: 3 }))).toBe(3)
    expect(lookupItemFields(c)).toEqual(expect.arrayContaining(['name', 'photo', 'status', 'city']))
    expect(lookupTableColumns(c)).toEqual(expect.arrayContaining(['photo', 'status', 'city']))
  })

  const items = [
    { value: 'a', label: 'Lisbon loft', description: 'Portugal', fields: { photo: 'https://img.example/a.jpg', status: 'Open', city: 'Lisbon' } },
    { value: 'b', label: 'Bad picture', fields: { photo: 'javascript:alert(1)' } },
  ]
  const render = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(LookupCardsView, {
    field: { key: 'stay', label: 'Stay', type: 'lookup' } as never, config: normalizeLookupConfig({ source: 'table', display: 'cards', cards: { image: 'photo', badge: 'status', fields: ['city'] } }),
    items, selected: ['a'], multiple: false, pickable: true, onToggle: () => {}, state: 'done', status: '', truncated: false, query: '', onQuery: () => {}, id: 'f-stay', noSource: false, ...props,
  } as never))

  it('pick one: a radio group of focusable cards; the chosen one is checked', () => {
    const html = render({})
    expect(html).toMatch(/role="radiogroup"/)
    expect(html.match(/role="radio"/g)).toHaveLength(2)
    expect(html).toMatch(/aria-checked="true"[^>]*data-lookup-card="a"/)
    expect(html).toMatch(/tabindex="0"/)
    expect(html).toMatch(/https:\/\/img\.example\/a\.jpg/)
    expect(html).not.toMatch(/javascript:/)
    expect(html).toMatch(/Open/)
    expect(html).toMatch(/Lisbon/)
  })

  it('pick several: checkboxes; display only: a plain list', () => {
    expect(render({ multiple: true })).toMatch(/role="checkbox"/)
    const view = render({ pickable: false })
    expect(view).toMatch(/role="list"/)
    expect(view).not.toMatch(/role="radio"|tabindex/)
  })
})
