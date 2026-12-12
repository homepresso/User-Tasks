/**
 * The app header's Refresh (components/apps/page-refresh.ts): every widget
 * query on the page reads again (other apps' widgets in open panels too),
 * those reads skip the shared reference cache (askFresh → { fresh: true }),
 * and "Page refreshed" rules can react. Plus nav.show_refresh.
 */
import { describe, expect, it } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { refreshAppPage, APP_PAGE_REFRESHED_EVENT, type PageRefreshedDetail } from '@/components/apps/page-refresh'
import { wantsFresh } from '@/components/apps/widgets/fresh'
import { RULE_TRIGGERS, TRIGGER_PAYLOAD, appRuleSchema, ruleMatches } from '@/lib/apps/rules'
import { appNavSchema, normaliseNav } from '@/lib/apps/schema'

describe('page refresh', () => {
  it('re-fetches every widget on the page (tabs / panels / other apps), skipping the reference cache, then raises page refreshed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const calls: string[] = []
    const keys = [
      ['apps', 'widget', 'app-1', 'host', 'timeline', {}],
      ['apps', 'widget', 'app-1', 'host', 'tab_grid', {}],
      ['apps', 'widget', 'app-2', 'booking', 'panel_card', {}], // a cross-app panel open on the page
    ]
    // Mounted (active) queries, as the widgets on screen hold them.
    const observers = keys.map((k) => new QueryObserver(client, { queryKey: k, queryFn: async () => { calls.push(String(k[4])); return { fresh: wantsFresh(String(k[2]), String(k[4])) } }, staleTime: 30_000 }))
    const unsubs = observers.map((o) => o.subscribe(() => {}))
    await Promise.all(keys.map((k) => client.getQueryCache().find({ queryKey: k })!.promise))
    calls.length = 0
    expect(wantsFresh('app-1', 'timeline') && wantsFresh('app-2', 'x')).toBe(false)

    const target = new EventTarget()
    const seen: PageRefreshedDetail[] = []
    target.addEventListener(APP_PAGE_REFRESHED_EVENT, (e) => seen.push((e as CustomEvent<PageRefreshedDetail>).detail))
    await refreshAppPage(client, { id: 'app-1' }, 'host', target)

    expect(calls.sort()).toEqual(['panel_card', 'tab_grid', 'timeline'])
    // Every read asked the server for a fresh answer (the shared reference cache is bypassed).
    for (const k of keys) expect(client.getQueryData(k)).toEqual({ fresh: true })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ app: 'app-1', page: 'host' })
    unsubs.forEach((u) => u())
  })

  it('a "page_refreshed" rule trigger with event.page / event.at', () => {
    expect(RULE_TRIGGERS).toContain('page_refreshed')
    expect(TRIGGER_PAYLOAD.page_refreshed).toEqual(['event.page', 'event.at'])
    const rule = appRuleSchema.parse({ id: 'r', when: { type: 'page_refreshed' }, then: [{ type: 'message', text: 'Refreshed' }] })
    expect(ruleMatches(rule as never, { type: 'page_refreshed', payload: { page: 'host', at: 'now' } } as never)).toBe(true)
    expect(ruleMatches(rule as never, { type: 'page_loaded', payload: { page: 'host' } } as never)).toBe(false)
  })

  it('nav.show_refresh: shown unless false', () => {
    expect(normaliseNav({}).show_refresh).toBeUndefined()
    expect(appNavSchema.parse({ show_refresh: false }).show_refresh).toBe(false)
    expect(appNavSchema.safeParse({ show_refresh: 'no' }).success).toBe(false)
  })
})
