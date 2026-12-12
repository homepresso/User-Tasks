/** Smaller queue items: row-action disable_if / show_if on page values, filter show_if, 16 filters, pickers that skip blanks. */
import { describe, expect, it } from 'vitest'
import { MAX_FILTERS, pageFilterSchema, rowActionSchema, WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { conditionsHold } from '@/lib/apps/field-format'
import { mapReferenceOptions } from '@/lib/services/app-prompt-options'
import { conditionsMet } from '@/lib/apps/rules'

const scope = (vars: Record<string, unknown>, filters: Record<string, unknown> = {}, row?: Record<string, unknown>) => ({ param: {}, var: vars, filter: filters, sys: { user: { id: 'u' }, now: new Date().toISOString(), today: '2026-12-04' }, widget: {}, ...(row ? { event: { row } } : {}) }) as never

describe('small queue items', () => {
  it('row actions take disable_if over the page’s variables (and show_if reads them too)', () => {
    const a = rowActionSchema.parse({ label: 'Notify selected', bulk: 'once', disable_if: { match: 'any', conditions: [{ column: 'var.push_title', operator: 'is_not_set' }, { column: 'var.push_message', operator: 'is_not_set' }] } })
    expect(conditionsMet(a.disable_if as never, scope({ push_title: '', push_message: 'x' }))).toBe(true)
    expect(conditionsMet(a.disable_if as never, scope({ push_title: 'Hi', push_message: 'x' }))).toBe(false)
    expect(conditionsMet({ match: 'all', conditions: [{ column: 'row.status', operator: 'neq', value: 'void' }, { column: 'filter.mode', operator: 'eq', value: 'live' }] } as never, scope({}, { mode: 'live' }, { status: 'active' }))).toBe(true)
  })
  it('a page filter can show only while another filter holds', () => {
    const f = pageFilterSchema.parse({ id: 'class', kind: 'text', label: 'Class', show_if: { conditions: [{ column: 'filter.audience', operator: 'eq', value: 'class' }] } })
    expect(conditionsHold(f.show_if!, { filter: { audience: 'class' } })).toBe(true)
    expect(conditionsHold(f.show_if!, { filter: { audience: 'all' } })).toBe(false)
  })
  it('up to 16 page filters', () => {
    expect(MAX_FILTERS).toBe(16)
  })
  it('pickers skip blank / listed values', () => {
    const rows = [{ v: 'Denver, CO' }, { v: ', ' }, { v: '' }, { v: 'Unknown' }, { v: ' - ' }]
    expect(mapReferenceOptions(rows, { value_field: 'v', exclude_blank: true }).map((o) => o.value)).toEqual(['Denver, CO', 'Unknown'])
    expect(mapReferenceOptions(rows, { value_field: 'v', exclude_blank: true, exclude: ['unknown'] }).map((o) => o.value)).toEqual(['Denver, CO'])
    expect(mapReferenceOptions(rows, { value_field: 'v' }).map((o) => o.value)).toEqual(['Denver, CO', ', ', 'Unknown', ' - '])
  })
  it('card_view row actions accept disable_if too', () => {
    expect(WIDGET_CONFIG_SCHEMAS.card_view.safeParse({ row_actions: [{ label: 'Re-send', disable_if: { conditions: [{ column: 'row.status', operator: 'eq', value: 'void' }] } }] }).success).toBe(true)
  })
})
