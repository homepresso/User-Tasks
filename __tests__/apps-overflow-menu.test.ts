import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/apps/x', useSearchParams: () => new URLSearchParams() }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { ActionButtons } from '@/components/apps/widgets/action-buttons'

const WF = '0f000000-0000-4000-8000-0000000000a1'
const config = WIDGET_CONFIG_SCHEMAS.actions.parse({ menu_label: 'More', buttons: [
  { label: 'Deactivate', style: 'danger', action: { kind: 'open_page', page_slug: 'x' } },
  { label: 'Ban host', menu: true, color: 'danger', action: { kind: 'start_workflow', workflow_id: WF, inputs: { id: '{{filter.host}}' } } },
  { label: 'View application', menu: true, action: { kind: 'open_page', page_slug: 'app' } },
] })

describe('overflow menus', () => {
  it('schema: button menu, widget menu_label / menu_icon, grid row_actions_display and row action menu', () => {
    expect(config.buttons[1].menu).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.parse({ row_actions_display: 'menu', row_actions: [{ label: 'A', inline: true, menu: true }] })).toMatchObject({ row_actions_display: 'menu' })
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.safeParse({ row_actions_display: 'dropdown' }).success).toBe(false)
  })
  it('menu buttons keep their index for derived rules', () => {
    const rules = derivedButtonRules({ widgets: [{ id: 'hdr', type: 'actions', config }] })
    expect(rules.map((r) => (r.when as { button?: number }).button)).toEqual([1])
  })
  it('menu buttons are not drawn as buttons; one ⋮ trigger is', () => {
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ActionButtons, { config: config as never, context: { app: 'a', page: 'p', filters: {} } as never, widgetId: 'hdr' })))
    expect(html).toContain('Deactivate')
    expect(html).not.toContain('Ban host')
    expect(html).toContain('data-more-menu')
    expect(html).toContain('aria-label="More"')
  })
})

describe('grid bulk action once', () => {
  it('one event with every selected row; the derived rule reads {{selected.*}}', async () => {
    const { rowActionOnceEvent } = await import('@/lib/apps/events')
    const e = rowActionOnceEvent('people', 0, 'Notify', [{ id: 'u1', name: 'A' }, { id: 'u2', name: 'B' }])
    expect(e.payload).toMatchObject({ count: 2, selected: { ids: ['u1', 'u2'], count: 2 } })
    const grid = { widgets: [{ id: 'people', type: 'data_grid', config: { row_actions: [{ label: 'Notify', bulk: 'once', confirm: { title: 'Notify {{selected.count}} people?' }, action: { kind: 'start_workflow', workflow_id: WF, inputs: { user_ids: '{{selected.ids}}', n: '{{selected.count}}', json: '{{=TO_JSON(selected.ids)}}' } } }] } }] }
    const [rule] = derivedButtonRules(grid)
    const text = JSON.stringify(rule.then)
    expect(text).toContain('{{event.selected.ids}}')
    expect(text).toContain('Notify {{event.selected.count}} people?')
    expect(text).toContain('TO_JSON(event.selected.ids)')
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.safeParse({ row_actions: [{ label: 'x', bulk: 'all' }] }).success).toBe(false)
  })
  it('the server keeps a long selected list', async () => {
    const { slotValues } = await import('@/lib/services/app-rule-actions')
    const action = { type: 'start_workflow', workflow_id: WF, inputs: { user_ids: '{{event.selected.ids}}' } } as never
    const ids = Array.from({ length: 200 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const slot = Object.keys(slotValues(action, {}))[0]
    expect(JSON.parse(slotValues(action, { [slot]: ids })[slot])).toHaveLength(200)
  })
})
