import { describe, expect, it } from 'vitest'
import { actionButtonSchema } from '@/lib/apps/schema'
import { targetOf } from '@/lib/apps/panels'
import { hrefOf } from '@/components/apps/panels'
import { appRuleSchema, ruleProblems } from '@/lib/apps/rules'
import { clickRuleFor } from '@/lib/apps/click-rules'

describe('opening a page of another app', () => {
  it('a button carries the app; the target links into it with the filters', () => {
    const b = actionButtonSchema.parse({ label: 'Ticket', action: { kind: 'open_page', page_slug: 'ticket', app: 'northwind-support', filters: { ticket: '{{filter:ticket}}' } } })
    const t = targetOf(b.action)!
    expect(t).toMatchObject({ t: 'page', slug: 'ticket', app: 'northwind-support' })
    expect(hrefOf({ ...t, filters: { ticket: 'T1' } } as never, '/apps', 'people')).toBe('/apps/northwind-support/ticket?f.ticket=T1')
    expect(hrefOf({ t: 'page', slug: 'user' } as never, '/apps', 'people')).toBe('/apps/people/user')
  })
  it('rules and on_click open another app\'s page; it is not checked against this app\'s pages', () => {
    const r = appRuleSchema.parse({ id: 'r', when: { type: 'row_click', widget: 'g' }, then: [{ type: 'navigate', page_slug: 'booking', app: 'classes', params: {}, filters: { booking: '{{event.row._id}}' } }] })
    const problems = ruleProblems([r], { params: [], vars: [], filters: [], widgets: new Map([['g', { type: 'data_grid' }]]), pages: ['home'] } as never)
    expect(problems.some((p: any) => /not in this app/.test(p.message))).toBe(false)
    const click = clickRuleFor({ id: 'g', type: 'data_grid' }, { kind: 'page', page_slug: 'booking', app: 'classes', filters: { booking: '{{event.row._id}}' } }, [])
    expect((click.then[0] as any).target).toMatchObject({ kind: 'page', page_slug: 'booking', app: 'classes' })
    expect(appRuleSchema.safeParse(click).success).toBe(true)
  })
})
