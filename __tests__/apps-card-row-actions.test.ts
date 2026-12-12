/** card_view parity with data_grid: row actions (rules, show_if keys, menu), lookups / computed fields and reference_where. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => ({ value: null as unknown, lastConfig: null as unknown }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async (_ctx: unknown, c: unknown) => { read.lastConfig = c; return read.value }) }))
vi.mock('@/lib/services/app-reference-lookups', async (orig) => ({ ...(await orig<object>()), applyLookups: vi.fn(async (_ctx: unknown, rows: Array<Record<string, unknown>>) => ({ rows: rows.map((r) => ({ ...r, host_name: `Host ${r.hostId}` })), notes: [] })) }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { cardViewData } from '@/lib/services/app-card-sources'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { cardEventKeys } from '@/lib/services/app-widgets'
import { WIDGET_EVENTS_BY_TYPE } from '@/lib/apps/widget-events'
import { CardRowActions } from '@/components/apps/widgets/data-widgets'

const WF = '0f000000-0000-4000-8000-00000000c0de'
const cfg = (patch: Record<string, unknown> = {}) => WIDGET_CONFIG_SCHEMAS.card_view.parse({
  source: 'reference', reference_id: '0f000000-0000-4000-8000-0000000000ab',
  template: { title: 'code', fields: [{ key: 'host_name', label: 'Host' }, { key: 'balance_text' }] },
  lookups: [{ column: 'host_name', reference_id: '0f000000-0000-4000-8000-0000000000ac', key_field: 'hostId', field: 'displayName' }],
  computed: [{ column: 'balance_text', expression: '{{balance}} left' }],
  reference_where: [{ field: 'status', op: '!=', value: 'void' }, { field: 'host_name', op: '==', value: 'Host h1' }],
  row_actions: [{ label: 'Re-send', inline: true, show_if: { conditions: [{ column: 'row.status', operator: 'neq', value: 'void' }] }, action: { kind: 'start_workflow', workflow_id: WF, inputs: { card_id: '{{row.id}}', email: '{{row.buyerEmail}}' } } }],
  row_actions_display: 'menu', ...patch,
} as never)

describe('card_view row actions, lookups and reference_where', () => {
  it('lookup and computed fields fill the template; clauses on them run after, the rest filter the read', async () => {
    read.value = { records: [{ id: 'a', code: 'GC1', hostId: 'h1', balance: 10, status: 'active' }, { id: 'b', code: 'GC2', hostId: 'h2', balance: 5, status: 'active' }], truncated: false, name: 'Gift cards', cached: false, next_cursor: null }
    const out = await cardViewData({ actorId: 'u' } as never, cfg(), { params: {}, filters: {}, widgetKey: 'w', preview: false }) as any
    expect(out.cards.map((x: any) => x.id)).toEqual(['a'])
    expect(out.cards[0].fields.map((f: any) => f.value)).toEqual(['Host h1', '10 left'])
    // The read got only the clause on a raw field.
    expect((read.lastConfig as any).reference_where).toEqual([{ field: 'status', op: '!=', value: 'void' }])
  })
  it('row actions with an action become row_action rules for the card view', () => {
    const rules = derivedButtonRules({ widgets: [{ id: 'cards', type: 'card_view', config: cfg() }] })
    expect(rules).toHaveLength(1)
    expect(rules[0].when).toMatchObject({ type: 'row_action', widget: 'cards', button: 0 })
    const start = (rules[0].then as any[]).find((a) => a.type === 'start_workflow')
    expect(start.inputs).toEqual({ card_id: '{{event.row.id}}', email: '{{event.row.buyerEmail}}' })
    expect(WIDGET_EVENTS_BY_TYPE.card_view).toContain('row_action')
  })
  it('API reference cards carry the keys their row actions and show_if read', () => {
    const keys = cardEventKeys({ widgets: [{ id: 'cards', type: 'card_view', config: cfg() }] }, { id: 'cards', config: cfg() })
    expect(keys).toEqual(expect.arrayContaining(['buyerEmail', 'status']))
  })
  it('a ⋮ menu or buttons; nothing without actions', () => {
    const menu = renderToStaticMarkup(createElement(CardRowActions, { actions: [{ a: { label: 'Re-send' }, i: 0 }], menu: true, busy: false, cardId: 'a', onRun: () => {} }))
    expect(menu).toMatch(/data-card-row-menu="a"/)
    expect(menu).toMatch(/data-card-stop/)
    const buttons = renderToStaticMarkup(createElement(CardRowActions, { actions: [{ a: { label: 'Re-send' }, i: 0 }], menu: false, busy: false, cardId: 'a', onRun: () => {} }))
    expect(buttons).toMatch(/data-card-row-action="0"[^>]*>.*Re-send|Re-send/)
    expect(renderToStaticMarkup(createElement(CardRowActions, { actions: [], menu: false, busy: false, cardId: 'a', onRun: () => {} }))).toBe('')
  })
})
