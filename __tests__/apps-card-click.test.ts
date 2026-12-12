/**
 * Card clicks (owner report, Dec 2026): the whole card is the click target
 * (keyboard too) while inner controls keep their clicks; the Rules dialog's
 * click triggers list every widget on the page that raises them (app rules
 * too); a card click carries the clicked record (event.card.* / event.row.*).
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { cardEventRecord, cardKeyActivates, cardRowRecord, fromInnerControl } from '@/lib/apps/card-click'
import { cardExtras, cardRow, toCard, CARD_ROW_KEYS } from '@/lib/services/app-card-sources'
import { eventKeysRead, listens, normaliseRules, TRIGGER_PAYLOAD } from '@/lib/apps/rules'
import { triggerWidgetOptions, triggerWidgetTokens, eventKeysFor } from '@/components/apps/rules-builder'
import { ruleEventOf } from '@/components/apps/runtime'
import { CardItem, cardListClass, cardPreset, groupCards } from '@/components/apps/widgets/data-widgets'
import { WIDGET_CONFIG_SCHEMAS, type AppWidget } from '@/lib/apps/schema'
import { listRuleTypes } from '@/lib/services/apps'

const cardConfig = (patch: Record<string, unknown> = {}) => WIDGET_CONFIG_SCHEMAS.card_view.parse({
  source: 'table', table_id: '11111111-1111-4111-8111-111111111111',
  template: { title: 'name', subtitle: 'owner', badge: 'stage', fields: [{ key: 'amount', label: 'Amount', format: 'currency' }] },
  ...patch,
})

const record = { id: 'r1', name: 'Acme renewal', owner: 'Dana', stage: 'Won', amount: 12000, deal_id: 'D-42', region: 'West', notes: { name: 'x' } }

describe('card click payload', () => {
  const c = cardConfig()
  const card = toCard(record, 'r1', c, [], { rowKeys: 'all' })

  it('carries the whole record for table sources (row), template values and outputs', () => {
    expect(card.values).toMatchObject({ name: 'Acme renewal', owner: 'Dana', stage: 'Won' })
    expect(card.row).toMatchObject({ deal_id: 'D-42', region: 'West' })
    const ev = cardEventRecord(card, 'r1', c.template.fields.map((f) => f.key))
    expect(ev).toMatchObject({ id: 'r1', key: 'r1', title: 'Acme renewal', subtitle: 'Dana', badge: 'Won', deal_id: 'D-42', region: 'West', name: 'Acme renewal' })
    expect(ev.amount_text).toMatch(/12,000/)
    const row = cardRowRecord(card)
    expect(row).toMatchObject({ id: 'r1', deal_id: 'D-42', amount: '12000', name: 'Acme renewal' })
    expect(row.title).toBeUndefined()
  })

  it('the key is the clicked value (click_key) and template outputs win in event.card only', () => {
    const withTitleCol = toCard({ ...record, title: 'raw title column' }, 'r1', c, [], { rowKeys: 'all' })
    const ev = cardEventRecord(withTitleCol, 'D-42', [])
    expect(ev.key).toBe('D-42')
    expect(ev.title).toBe('Acme renewal')
    expect(cardRowRecord(withTitleCol).title).toBe('raw title column')
  })

  it('API reference cards carry only the listed keys; the row is capped', () => {
    const ref = toCard(record, 'r1', c, [], { rowKeys: ['deal_id'] })
    expect(ref.row).toEqual({ deal_id: 'D-42' })
    const none = toCard(record, 'r1', c)
    expect(none.row).toBeUndefined()
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'v'.repeat(3000)]))
    const row = cardRow(wide, 'all', {})!
    expect(Object.keys(row)).toHaveLength(CARD_ROW_KEYS)
    expect(row.k0.length).toBe(500)
    expect(cardRow({ __proto__: 'x', ok: 1 } as never, ['__proto__', 'ok'], {})).toEqual({ ok: '1' })
  })

  it('runtime: event.row is the record, event.card the card record', () => {
    const e = ruleEventOf({ type: 'card_click', widget: 'cards', value: 'r1', card: { id: 'r1', title: 'T' }, row: { id: 'r1', deal_id: 'D-42' } })
    expect(e.payload.card).toEqual({ id: 'r1', title: 'T' })
    expect(e.payload.row).toEqual({ id: 'r1', deal_id: 'D-42' })
    const old = ruleEventOf({ type: 'card_click', widget: 'cards', value: 'r1', card: { id: 'r1' } })
    expect(old.payload.row).toEqual({ id: 'r1' })
  })

  it('rules read keys are found (for API reference cards)', () => {
    const rules = normaliseRules([
      { id: 'a', enabled: true, when: { type: 'card_click', widget: 'cards' }, then: [{ type: 'message', text: 'Deal {{event.card.deal_id}} in {{event.row.region}} {{event.card.title}}', tone: 'info' }] },
      { id: 'b', enabled: true, when: { type: 'card_click', widget: 'other' }, then: [{ type: 'message', text: '{{event.row.secret}}', tone: 'info' }] },
      { id: 'c', enabled: true, when: { type: 'card_click' }, then: [{ type: 'open_target', target: { kind: 'form', form_id: '11111111-1111-4111-8111-111111111111', params: { x: { from: 'event', key: 'row.owner_email' } } }, open_mode: { mode: 'modal', width: 'md', motion: 'auto' } }] },
    ])
    expect(eventKeysRead(rules, 'card_click', 'cards').sort()).toEqual(['deal_id', 'owner_email', 'region'])
  })

  it('documents the payload (TRIGGER_PAYLOAD, apps_rule_types)', () => {
    expect(TRIGGER_PAYLOAD.card_click).toEqual(expect.arrayContaining(['event.card.title', 'event.card.subtitle', 'event.card.description', 'event.card.image', 'event.card.badge', 'event.card.key', 'event.row.<column>', 'event.card.<field>_text']))
    const types = listRuleTypes() as { card_click: string }
    expect(types.card_click).toMatch(/whole card/)
    expect(types.card_click).toMatch(/event\.row\.<column>/)
  })
})

describe('whole-card click target', () => {
  // Minimal stand-ins for DOM nodes: closest() walks up `parent`.
  type Node = { tag: string; role?: string; parent?: Node; closest: (s: string) => Node | null; contains: (n: unknown) => boolean }
  const node = (tag: string, parent?: Node, role?: string): Node => {
    const n: Node = {
      tag, role, parent,
      closest(sel) {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        let cur: Node | undefined = n
        const tags = sel.split(',').map((x) => x.trim())
        while (cur) {
          if (tags.includes(cur.tag) || (cur.tag === 'a' && tags.includes('a[href]')) || (cur.role && tags.includes(`[role="${cur.role}"]`))) return cur
          cur = cur.parent
        }
        return null
      },
      contains(x) { let cur = x as Node | undefined; while (cur) { if (cur === n) return true; cur = cur.parent } return false },
    }
    return n
  }
  const card = node('div', node('li'), 'button')
  const text = node('p', node('div', card))
  const action = node('button', node('div', card))
  const actionIcon = node('svg', action)
  const link = node('a', card)
  const menu = node('div', card, 'menu')

  it('a click on text, a picture or padding clicks the card', () => {
    expect(fromInnerControl(text, card)).toBe(false)
    expect(fromInnerControl(card, card)).toBe(false)
  })

  it('inner buttons, links and menus keep their own clicks', () => {
    expect(fromInnerControl(action, card)).toBe(true)
    expect(fromInnerControl(actionIcon, card)).toBe(true)
    expect(fromInnerControl(link, card)).toBe(true)
    expect(fromInnerControl(menu, card)).toBe(true)
  })

  it('Enter / Space on the focused card activate it, not on an inner control', () => {
    expect(cardKeyActivates('Enter', card, card)).toBe(true)
    expect(cardKeyActivates(' ', card, card)).toBe(true)
    expect(cardKeyActivates('Enter', action, card)).toBe(false)
    expect(cardKeyActivates('a', card, card)).toBe(false)
  })

  it('a clickable card renders as one focusable button with a focus ring; no title-only button', () => {
    const c = cardConfig({ actions: [{ kind: 'detail', label: 'Details' }] })
    const card = toCard(record, 'r1', c, [], { rowKeys: 'all' })
    const html = renderToStaticMarkup(createElement(CardItem, { card, c, preset: cardPreset(c), compact: false, active: false, onActivate: () => {}, valueColors: {}, actions: createElement('button', { type: 'button', 'data-card-action': 'detail' }, 'Details'), clickValue: 'r1' }))
    expect(html).toMatch(/^<div[^>]*role="button"/)
    expect(html).toMatch(/tabindex="0"/)
    expect(html).toMatch(/focus-visible:ring-2/)
    expect(html).toMatch(/aria-label="Acme renewal"/)
    expect(html).toMatch(/data-card-clickable/)
    expect(html).toMatch(/<h3[^>]*>Acme renewal<\/h3>/)
    expect(html).toMatch(/data-card-action="detail"/)
    const plain = renderToStaticMarkup(createElement(CardItem, { card, c, preset: cardPreset(c), compact: false, active: false, onActivate: null, valueColors: {}, actions: null }))
    expect(plain).not.toMatch(/role="button"/)
    expect(plain).not.toMatch(/tabindex/)
  })

  it('the card view widget and Kanban cards use the guard and stop propagation from actions', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('components/apps/widgets/data-widgets.tsx', 'utf8')
    const fn = src.slice(src.indexOf('export function CardViewWidget'), src.indexOf('/* ── ', src.indexOf('export function CardViewWidget')) > 0 ? src.indexOf('/* ── ', src.indexOf('export function CardViewWidget')) : undefined)
    expect(fn).toMatch(/e\.stopPropagation\(\); runAction/)
    expect(fn).not.toMatch(/hover:underline" title=\{card\.title\} onClick/)
    const board = readFileSync('components/apps/widgets/task-widgets.tsx', 'utf8')
    expect(board).toMatch(/fromInnerControl\(e\.target, e\.currentTarget\)\) openCard\(card\)/)
  })
})

describe('card view layout extensions', () => {
  it('old specs keep their look (standard / compact) and new presets parse', () => {
    expect(cardPreset(cardConfig())).toBe('standard')
    expect(cardPreset(cardConfig({ layout: 'compact' }))).toBe('compact_row')
    const c = cardConfig({ template: { title: 'name', preset: 'image_left', image_aspect: '16:9', description_lines: 4, field_layout: 'grid', fields: Array.from({ length: 12 }, (_, i) => ({ key: `f${i}` })), badges: [{ key: 'region', colors: [{ value: 'West', tone: 'info' }] }], accent_key: 'stage', accent_colors: [{ value: 'Won', tone: 'success' }] }, columns: 3, gap: 'lg', density: 'compact', group_by: 'stage', selection: { mode: 'multi', variable: 'picked' }, layout: 'carousel', click_fields: ['deal_id'] })
    expect(cardPreset(c)).toBe('image_left')
    expect(cardListClass(c, 'image_left')).toMatch(/snap-x/)
    expect(cardListClass({ ...c, layout: 'grid' }, 'standard')).toMatch(/sm:grid-cols-3/)
    expect(() => cardConfig({ template: { title: 'x', fields: Array.from({ length: 13 }, (_, i) => ({ key: `f${i}` })) } })).toThrow()
  })

  it('extras: images, more badges, accent and group', () => {
    const c = cardConfig({ template: { title: 'name', images: 'pics', badges: [{ key: 'region', colors: [{ value: 'west', tone: 'info' }] }], accent_key: 'stage', accent_colors: [{ value: 'won', tone: 'success' }] } })
    const ex = cardExtras({ ...record, pics: ['https://a.example/1.png', 'javascript:alert(1)', 'https://a.example/2.png'] }, c.template, 'stage')
    expect(ex.images).toEqual({ urls: ['https://a.example/1.png', 'https://a.example/2.png'], count: 2 })
    expect(ex.badges).toEqual([{ text: 'West', tone: 'info' }])
    expect(ex.accent).toBe('success')
    expect(ex.group).toBe('Won')
    expect(cardExtras(record, cardConfig().template)).toEqual({})
    const cards = [toCard({ ...record, stage: 'Won' }, '1', { ...c, group_by: 'stage' }), toCard({ ...record, stage: 'Open' }, '2', { ...c, group_by: 'stage' }), toCard({ ...record, stage: 'Won' }, '3', { ...c, group_by: 'stage' })]
    expect(groupCards(cards).map((g) => [g.name, g.cards.map((x) => x.id)])).toEqual([['Won', ['1', '3']], ['Open', ['2']]])
  })
})

describe('trigger widget picker', () => {
  const w = (id: string, type: string, title?: string, config: Record<string, unknown> = {}): AppWidget => ({ id, type, title, w: 4, h: 4, config } as AppWidget)
  const widgets = [
    w('closing', 'card_view', 'Closing this month', cardConfig() as never), w('recent', 'card_view', 'Latest activity'), w('card-view-1', 'card_view'),
    w('grid', 'data_grid', 'Deals', { columns: ['name', 'amount'] }), w('chart', 'chart', 'By stage'), w('actions', 'actions', 'Actions'), w('hello', 'heading', 'Hi'),
  ]

  it('card clicked lists every card view on the page, with title and id', () => {
    const opts = triggerWidgetOptions('card_click', widgets)!
    expect(opts.map((o) => o.value)).toEqual(['', 'closing', 'recent', 'card-view-1'])
    expect(opts[1].label).toBe('Closing this month (closing)')
    expect(opts[3].label).toBe('Card view (card-view-1)')
  })

  it('app rules get the picker too (the owner’s rule had none)', () => {
    const opts = triggerWidgetOptions('card_click', widgets, 'app')!
    expect(opts[0].label).toMatch(/any page/)
    expect(opts.map((o) => o.value)).toContain('closing')
  })

  it('the other per-widget triggers list their widgets the same way', () => {
    expect(triggerWidgetOptions('row_click', widgets)!.map((o) => o.value)).toContain('grid')
    expect(triggerWidgetOptions('segment_click', widgets)!.map((o) => o.value)).toContain('chart')
    expect(triggerWidgetOptions('button_click', widgets)!.map((o) => o.value)).toContain('actions')
    expect(triggerWidgetOptions('row_action', widgets)!.map((o) => o.value)).toContain('grid')
    expect(triggerWidgetOptions('page_loaded', widgets)).toBeNull()
  })

  it('the token picker offers the chosen card view’s fields and its table’s columns', () => {
    const tokens = triggerWidgetTokens({ type: 'card_click', widget: 'closing' }, widgets, [{ id: '11111111-1111-4111-8111-111111111111', columns: [{ key: 'deal_id', name: 'Deal ID' }] }]).map((t) => t.name)
    expect(tokens).toEqual(expect.arrayContaining(['event.card.title', 'event.card.badge', 'event.card.amount', 'event.card.amount_text', 'event.card.name', 'event.row.deal_id']))
    expect(triggerWidgetTokens({ type: 'row_click', widget: 'grid' }, widgets).map((t) => t.name)).toEqual(['event.row.name', 'event.row.amount'])
    expect(triggerWidgetTokens({ type: 'card_click' }, widgets)).toEqual([])
    expect(eventKeysFor({ type: 'card_click', widget: 'closing' }, widgets)).toEqual(expect.arrayContaining(['card.title', 'card.amount', 'card.name']))
  })

  it('an app rule on any card view listens on every card view (fires anywhere on the card)', () => {
    const rules = normaliseRules([{ id: 'rule_1', enabled: true, when: { type: 'card_click' }, then: [{ type: 'message', text: 'Done. {{event.card.id}}', tone: 'success' }] }])
    expect(listens(rules, 'card_click', 'card-view-1')).toBe(true)
    expect(listens(rules, 'card_click', 'closing')).toBe(true)
  })
})
