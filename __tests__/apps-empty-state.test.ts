/**
 * Data widget empty states (empty: title, text, filtered_text, icon, one
 * button): schema on every data widget, governance drops a button the viewer
 * may not see / use, a workflow start with a prompt derives its page rule
 * (button index EMPTY_ACTION_BUTTON), and the renderer keeps the built-in
 * message when nothing is configured.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/apps/x', useSearchParams: () => new URLSearchParams() }))

import { WIDGET_CONFIG_SCHEMAS, normalisePageLayout, emptyStateSchema } from '@/lib/apps/schema'
import { presentLayout, widgetBindings, type ObjectFacts } from '@/lib/apps/governance'
import { EMPTY_ACTION_BUTTON, derivedButtonRules } from '@/lib/apps/button-rules'
import { ruleMatches } from '@/lib/apps/rules'
import { WidgetEmpty, filtersActive } from '@/components/apps/widgets/empty-state'

const WF = '0f000000-0000-4000-8000-0000000000a1'
const FORM = '0f000000-0000-4000-8000-0000000000b1'
const TABLE = '0f000000-0000-4000-8000-0000000000d1'
const createAd = { label: 'Create your first ad', icon: 'Plus', action: { kind: 'start_workflow', workflow_id: WF, inputs: { title: '{{prompt.title}}' }, prompt: { title: 'New ad', fields: [{ name: 'title', label: 'Title', required: true }] } } }
const facts = (perms: string[], workflows: string[] = [WF]): ObjectFacts => ({
  can: (p) => perms.includes(p),
  formGrants: new Set(),
  exists: { form: new Set([FORM]), workflow: new Set(workflows), data_table: new Set([TABLE]), report: new Set() },
  visibleReports: new Set(),
} as ObjectFacts)

describe('empty state schema', () => {
  it('every data widget takes empty; existing configs are unchanged', () => {
    for (const t of ['data_grid', 'card_view', 'filtered_list', 'table_view', 'record_details', 'conversation'] as const) {
      const parsed = WIDGET_CONFIG_SCHEMAS[t].parse({ empty: { title: 'No ads yet', text: 'Ads show here.', filtered_text: 'No ads match', icon: 'Megaphone', action: createAd } }) as { empty: { action: { style: string } } }
      expect(parsed.empty.action.style).toBe('primary')
      expect(Object.keys(WIDGET_CONFIG_SCHEMAS[t].parse({}))).not.toContain('empty')
    }
    expect(emptyStateSchema.safeParse({ title: 'x', unknown: 1 }).success).toBe(false)
    expect(emptyStateSchema.safeParse({ action: { label: 'Claim', action: { kind: 'claim_next' } } }).success).toBe(false)
  })
})

describe('empty state governance', () => {
  const layout = normalisePageLayout({ widgets: [{ id: 'ads', type: 'card_view', w: 12, h: 6, config: { source: 'table', table_id: TABLE, empty: { title: 'No ads yet', action: createAd } } }] })
  const actionOf = (perms: string[], role: 'viewer' | 'contributor', workflows?: string[], visibility?: unknown) => {
    const l = visibility ? normalisePageLayout({ widgets: [{ ...layout.widgets[0], config: { ...(layout.widgets[0].config as object), empty: { title: 'No ads yet', action: { ...createAd, visibility } } } }] }) : layout
    const w = presentLayout(l, facts(perms, workflows), role).widgets[0]
    return (w?.config as { empty?: { title?: string; action?: unknown } } | undefined)?.empty
  }
  it('binds the button\'s target as optional (the widget never depends on it)', () => {
    const objects = widgetBindings(layout.widgets[0]).objects
    expect(objects.find((o) => o.kind === 'workflow')).toMatchObject({ id: WF, need: 'start', optional: true })
  })
  it('keeps the button for contributors who may start; drops it for viewers, missing workflows and visibility rules — the texts stay', () => {
    const can = ['workflows.activate', 'workflows.view', 'data.view']
    expect(actionOf(can, 'contributor')?.action).toBeTruthy()
    expect(actionOf(can, 'viewer')).toEqual({ title: 'No ads yet', action: null })
    expect(actionOf(can, 'contributor', [])?.action).toBeNull()
    expect(actionOf(can, 'contributor', undefined, { app_roles: ['editor'], teams: [], roles: [] })?.action).toBeNull()
  })
})

describe('empty state button rule', () => {
  it('a workflow start with inputs / prompt derives a rule on button EMPTY_ACTION_BUTTON of the widget', () => {
    const rules = derivedButtonRules({ widgets: [{ id: 'ads', type: 'data_grid', config: { empty: { action: createAd } } }] })
    expect(rules).toHaveLength(1)
    expect(rules[0].when).toMatchObject({ type: 'button_click', widget: 'ads', button: EMPTY_ACTION_BUTTON })
    expect(JSON.stringify(rules[0].then)).toContain(WF)
    expect(ruleMatches(rules[0], { type: 'button_click', widget: 'ads', button: EMPTY_ACTION_BUTTON } as never)).toBe(true)
    expect(derivedButtonRules({ widgets: [{ id: 'ads', type: 'data_grid', config: { empty: { action: { label: 'Open', action: { kind: 'open_page', page_slug: 'ads' } } } } }] })).toEqual([])
  })
})

describe('empty state rendering', () => {
  const ctx = { app: 'a1', appSlug: 'ads', page: 'home', filters: {} } as never
  const html = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(WidgetEmpty as never, { context: ctx, widgetId: 'ads', filtered: false, fallback: 'Nothing here yet.', ...props })))
  it('no empty config: the built-in message, as before', () => {
    const out = html({ empty: undefined })
    expect(out).toContain('Nothing here yet.')
    expect(out).not.toContain('data-empty-configured')
  })
  it('configured: title, text, filtered text and the button', () => {
    const out = html({ empty: { title: 'No ads yet', text: 'Ads you create show here.', filtered_text: 'No ads match those filters', action: { ...createAd, style: 'primary', color: 'theme', size: 'md', shape: 'rounded', icon_position: 'left', full_width: false } } })
    expect(out).toContain('No ads yet')
    expect(out).toContain('Ads you create show here.')
    expect(out).toContain('data-empty-action="start_workflow"')
    expect(out).toContain('Create your first ad')
    const filtered = html({ filtered: true, empty: { title: 'No ads yet', text: 'Ads you create show here.', filtered_text: 'No ads match those filters' } })
    expect(filtered).toContain('No ads match those filters')
    expect(filtered).not.toContain('Ads you create show here.')
  })
  it('a hidden (show_if not met) button is not drawn; texts are escaped', () => {
    const out = html({ empty: { title: '<b>x</b>', action: { ...createAd, hidden_now: true } } })
    expect(out).not.toContain('data-empty-action')
    expect(out).toContain('&lt;b&gt;x&lt;/b&gt;')
  })
  it('filtersActive', () => {
    expect(filtersActive({ a: null, b: '', c: [] })).toBe(false)
    expect(filtersActive({ a: 'x' })).toBe(true)
  })
})
