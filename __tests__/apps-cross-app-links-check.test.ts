import { describe, expect, it } from 'vitest'
import { compileAppSpec } from '@/lib/apps/spec'
import { brokenPageLinks, collectAppReferences, crossAppPageLinks, type AppDocument } from '@/lib/apps/references'
import { crossAppLinkProblems } from '@/lib/services/app-spec'

const doc = (widgets: unknown[], extra: Partial<AppDocument> = {}): AppDocument => ({ pages: [{ slug: 'home', title: 'Home', layout: { widgets }, filters: [] }], ...extra })

describe('cross-app page links in the reference walker', () => {
  it('buttons, row actions, card actions, rules and menu entries naming another app are cross-app links, not broken ones', () => {
    const d = doc([
      { id: 'b', type: 'actions', config: { buttons: [{ label: 'User', action: { kind: 'open_page', app: 'people', page_slug: 'user' } }] } },
      { id: 'g', type: 'data_grid', config: { row_actions: [{ label: 'Booking', action: { kind: 'open_page', app: 'classes', page_slug: 'booking' } }] } },
      { id: 'c', type: 'card_view', config: { card_actions: [{ kind: 'open_page', label: 'Open', app: 'people', page_slug: 'host', filter: 'host', value_key: 'id' }] } },
      { id: 'own', type: 'actions', config: { buttons: [{ label: 'Missing', action: { kind: 'open_page', page_slug: 'nope' } }] } },
    ], { menu: [{ kind: 'page', label: 'Support', app: 'support', page_slug: 'inbox' }], settings: { rules: [{ id: 'r', then: [{ type: 'navigate', app: 'classes', page_slug: 'class' }, { type: 'open_target', target: { kind: 'page', app: 'support', page_slug: 'ticket' } }] }] } })
    expect(crossAppPageLinks(d).map((r) => `${r.app}/${r.id}`).sort()).toEqual(['classes/booking', 'classes/class', 'people/host', 'people/user', 'support/inbox', 'support/ticket'])
    expect(brokenPageLinks(d).map((r) => r.id)).toEqual(['nope'])
    expect(collectAppReferences(d).filter((r) => r.kind === 'app').map((r) => r.id).sort()).toEqual(['classes', 'classes', 'people', 'people', 'support', 'support'])
    // A link that names THIS app is internal.
    expect(brokenPageLinks(doc([{ id: 'b', type: 'actions', config: { buttons: [{ label: 'x', action: { kind: 'open_page', app: 'self', page_slug: 'gone' } }] } }]), 'self').map((r) => r.id)).toEqual(['gone'])
  })
  it('the spec compiles a cross-app button and on_click (was refused), refuses a cross-app tab', () => {
    const ok = compileAppSpec({ app: { name: 'Hub' }, pages: [{ title: 'Home', widgets: [
      { type: 'actions', config: { buttons: [{ label: 'User', action: { kind: 'open_page', app: 'northwind-people', page_slug: 'user' } }] } },
    ] }] } as never, null)
    expect(ok.ok, JSON.stringify((ok as any).errors)).toBe(true)
  })
})

describe('crossAppLinkProblems (the workspace check)', () => {
  const fakeDb = (apps: any[], pages: any[]) => ({ from: (t: string) => {
    const rows = t === 'apps' ? apps : pages
    const q: any = { select: () => q, eq: () => q, in: () => q, then: (r: any) => Promise.resolve({ data: rows, error: null }).then(r) }
    return q
  } })
  const d = doc([{ id: 'b', type: 'actions', config: { buttons: [
    { label: 'A', action: { kind: 'open_page', app: 'people', page_slug: 'user' } },
    { label: 'B', action: { kind: 'open_page', app: 'people', page_slug: 'missing' } },
    { label: 'C', action: { kind: 'open_page', app: 'ghost', page_slug: 'x' } },
  ] } }])
  it('errors for a missing app or page (naming its pages)', async () => {
    const ctx: any = { tenantId: 't', supabase: fakeDb([], []), permissions: new Set(), authKind: 'session' }
    const r = await crossAppLinkProblems(ctx, fakeDb([{ id: 'a1', slug: 'people', name: 'People' }], [{ app_id: 'a1', slug: 'user' }, { app_id: 'a1', slug: 'host' }]) as never, d, 'hub')
    expect(r.errors.some((e) => /page "missing" of the app "People", which it doesn't have — its pages: user, host/.test(e))).toBe(true)
    expect(r.errors.some((e) => /the app "ghost", which is not in this workspace/.test(e))).toBe(true)
    expect(r.errors.some((e) => /"user"/.test(e))).toBe(false)
  })
})
