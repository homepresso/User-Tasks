/**
 * Column / field format extras: a second line, an avatar, empty text and
 * tone rules — schema, the pure formatter (server card fields + client
 * cells), the reference grid's row data / search keys and the rendered cell.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { columnFormatSchema, cardFieldSchema } from '@/lib/apps/schema'
import { formatCardField, formatColumnValue, hasFieldExtras, initialsOf, toneByRules } from '@/lib/apps/field-format'
import { formatReadKeys } from '@/lib/services/app-reference-widgets'
import { toCard } from '@/lib/services/app-card-sources'
import { FormattedValue } from '@/components/apps/widgets/data-widgets'

const row = { name: 'Sam Lee', email: 'sam@example.com', photo: 'https://img.example.com/s.png', seats: 0, views: 12, listed: '2026-09-01T10:00:00Z', rating: null, venue: { name: 'Hall' } }

describe('format extras schema', () => {
  it('accepts the extras on column formats and card fields; rejects bad operators and tones', () => {
    expect(columnFormatSchema.parse({ secondary: 'email', avatar: 'photo', empty_text: 'No reviews', tone_rules: [{ when: { conditions: [{ column: 'row.seats', operator: 'eq', value: '0' }] }, tone: 'danger' }] })).toMatchObject({ secondary: 'email', avatar: 'photo' })
    expect(cardFieldSchema.parse({ key: 'name', avatar: true, secondary: 'venue.name', secondary_format: 'text' }).avatar).toBe(true)
    expect(columnFormatSchema.safeParse({ tone_rules: [{ when: { conditions: [{ column: 'x', operator: 'regex' }] }, tone: 'danger' }] }).success).toBe(false)
    expect(columnFormatSchema.safeParse({ tone_rules: [{ when: { conditions: [{ column: 'x', operator: 'eq' }] }, tone: 'pink' }] }).success).toBe(false)
    expect(columnFormatSchema.safeParse({ secondary_format: 'badge' }).success).toBe(false)
  })
})

describe('formatter', () => {
  it('no extras: exactly as before (null for plain text columns)', () => {
    expect(formatColumnValue('name', 'Sam', undefined)).toBeNull()
    expect(formatColumnValue('n', 5, { format: 'number' })).toEqual({ value: '5' })
    expect(hasFieldExtras({})).toBe(false)
  })
  it('second line (formatted), avatar (image or initials), empty text', () => {
    const f = formatColumnValue('name', row.name, { secondary: 'listed', secondary_format: 'date', avatar: 'photo' }, undefined, row)!
    expect(f.value).toBe('Sam Lee')
    expect(f.secondary).toMatch(/2026|Sep/)
    expect(f.avatar).toEqual({ url: 'https://img.example.com/s.png', initials: 'SL' })
    expect(formatColumnValue('name', row.name, { avatar: 'email' }, undefined, row)!.avatar).toEqual({ url: null, initials: 'SL' }) // not an https URL
    expect(formatColumnValue('rating', null, { format: 'number', empty_text: 'No reviews' }, undefined, row)).toMatchObject({ value: 'No reviews', empty: true })
    expect(formatColumnValue('rating', 4.5, { format: 'number', empty_text: 'No reviews' }, undefined, row)).toEqual({ value: '4.5' })
    expect(formatCardField({ key: 'name', secondary: 'venue.name' }, row.name, { row }).secondary).toBe('Hall')
  })
  it('tone rules: first match wins; badges take the tone, other formats a text colour', () => {
    const rules = [
      { when: { match: 'all' as const, conditions: [{ column: 'row.seats', operator: 'eq' as const, value: '0' }, { column: 'row.views', operator: 'gte' as const, value: '5' }] }, tone: 'danger' as const },
      { when: { match: 'all' as const, conditions: [{ column: 'seats', operator: 'gt' as const, value: '0' }] }, tone: 'success' as const },
    ]
    expect(toneByRules(rules, row)).toBe('danger')
    expect(toneByRules(rules, { ...row, seats: 3 })).toBe('success')
    expect(toneByRules(rules, { ...row, views: 1 })).toBeNull()
    expect(toneByRules([{ when: { match: 'all', conditions: [{ column: 'rating', operator: 'is_not_set' }] }, tone: 'warning' }], row)).toBe('warning')
    expect(formatColumnValue('views', 12, { format: 'number', tone_rules: rules }, undefined, row)).toMatchObject({ value: '12', tone_text: 'danger' })
    expect(formatColumnValue('status', 'open', { format: 'badge', tone_rules: rules }, undefined, row)).toMatchObject({ tone: 'danger' })
  })
  it('initials', () => {
    expect(initialsOf('Wheel throwing for beginners')).toBe('WT')
    expect(initialsOf('ana@example.com')).toBe('A')
    expect(initialsOf('')).toBe('?')
  })
})

describe('server', () => {
  it('reference grids send and search the fields formats read', () => {
    expect(formatReadKeys({ name: { secondary: 'email', avatar: 'photo' }, listed: { time_zone_field: 'tz' }, views: { tone_rules: [{ when: { conditions: [{ column: 'row.seats' }] } }] } })).toEqual({ secondary: ['email'], all: ['email', 'photo', 'tz', 'seats'] })
    expect(formatReadKeys(null)).toEqual({ secondary: [], all: [] })
  })
  it('card fields carry the second line, empty flag and rule tone', () => {
    const card = toCard(row, 'r1', { template: { title: 'name', image_style: 'none', badge_colors: [], fields: [
      { key: 'name', secondary: 'email' },
      { key: 'rating', format: 'number', empty_text: 'No reviews' },
      { key: 'views', format: 'number', tone_rules: [{ when: { match: 'all', conditions: [{ column: 'row.seats', operator: 'eq', value: '0' }] }, tone: 'danger' }] },
    ] } as never, actions: [], click_key: null } as never)
    expect(card.fields).toEqual([
      { label: 'name', icon: null, value: 'Sam Lee', secondary: 'sam@example.com' },
      { label: 'rating', icon: null, value: 'No reviews', empty: true },
      { label: 'views', icon: null, value: '12', tone: 'danger' },
    ])
  })
})

describe('rendered cell', () => {
  const html = (format: Record<string, unknown>, raw: unknown = row.name) => renderToStaticMarkup(createElement(FormattedValue, { column: { key: 'name' }, raw, format: format as never, label: 'Name', row }))
  it('two lines with an avatar; empty text muted; tone colour; image URL escaped', () => {
    const out = html({ secondary: 'email', avatar: 'photo' })
    expect(out).toContain('data-two-line')
    expect(out).toContain('sam@example.com')
    expect(out).toContain('src="https://img.example.com/s.png"')
    expect(html({ empty_text: 'Not seen since tracking began' }, null)).toContain('data-empty-text')
    expect(html({ format: 'number', tone_rules: [{ when: { match: 'all', conditions: [{ column: 'row.seats', operator: 'eq', value: '0' }] }, tone: 'danger' }] }, 3)).toContain('data-tone-text="danger"')
    expect(html({ avatar: true })).toContain('>SL<')
    expect(html({})).toBe('<span>Sam Lee</span>')
  })
})
