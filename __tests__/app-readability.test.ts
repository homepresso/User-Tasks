/**
 * App readability (lib/apps/readability): the app-wide tips the builder's
 * Checks list and the apps_* write tools return.
 */
import { describe, expect, it } from 'vitest'
import { appReadabilityChecks, isIdLikeName, type ReadabilityApp } from '@/lib/apps/readability'

const WF = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f'

function app(): ReadabilityApp {
  return {
    menu: [{ kind: 'page', label: 'Users', page_slug: 'users' }],
    rules: [{ id: 'click-users_grid', name: 'click-users_grid', when: { type: 'page_load' }, then: [] }],
    pages: [
      {
        slug: 'users', title: 'Users', icon: 'users',
        layout: {
          widgets: [
            { id: 'grid', type: 'data_grid', config: { on_click: { kind: 'open_page', page_slug: 'user', filters: { user_id: '{{row.id}}' } } } },
            { id: 'acts', type: 'actions', config: { buttons: [{ label: 'Invite', action: { kind: 'start_workflow', workflow_id: WF, inputs: { email: '{{x}}', nickname: '{{y}}' } } }] } },
          ],
          rules: [{ id: 'r1', when: { type: 'button_click' }, then: [] }, { id: 'btn-acts-0', name: null, when: { type: 'button_click' }, then: [] }],
        },
        filters: [],
      },
      { slug: 'user', title: 'User', icon: 'user', hidden: true, layout: { widgets: [] }, filters: [{ id: 'user_id', label: 'User', hidden: true }, { id: 'team_id', label: 'Team', hidden: true }] },
      { slug: 'orphan', title: 'Page 2', hidden: true, layout: { widgets: [] }, filters: [] },
      { slug: 'reports', title: 'Reports', icon: null, layout: { widgets: [] }, filters: [] },
    ],
  }
}

const workflows = { [WF]: { name: 'Invite a user', variables: [{ name: 'email', required: true }, { name: 'team', required: true }] } }

describe('appReadabilityChecks', () => {
  const checks = appReadabilityChecks(app(), workflows)
  const of = (code: string) => checks.filter((c) => c.code === code)

  it('rules: unnamed and id-like names (generated button rules are skipped)', () => {
    expect(of('rule_named_by_id').map((c) => c.rule)).toEqual(['click-users_grid'])
    expect(of('rule_unnamed').map((c) => c.rule)).toEqual(['r1'])
    expect(of('rule_unnamed')[0]).toMatchObject({ page: 'users', hint: expect.stringContaining('apps_page_update') })
  })

  it('pages: placeholder titles, missing icons, hidden pages nothing opens', () => {
    expect(of('page_missing_title').map((c) => c.page)).toEqual(['orphan'])
    expect(of('page_missing_icon').map((c) => c.page)).toEqual(['reports'])
    expect(of('hidden_page_unreachable').map((c) => c.page)).toEqual(['orphan'])
  })

  it('hidden filters nothing sets (a navigation passing it counts)', () => {
    expect(of('filter_never_set').map((c) => c.message)).toEqual([expect.stringContaining('Team')])
  })

  it('workflow inputs that do not match the declared user_variables', () => {
    const [c] = of('workflow_inputs_mismatch')
    expect(c.message).toContain('nickname')
    expect(c.message).toContain('team')
    expect(c).toMatchObject({ page: 'users', widget: 'acts' })
  })

  it('id-like names', () => {
    expect(isIdLikeName('click-users_grid')).toBe(true)
    expect(isIdLikeName('Open the user')).toBe(false)
    expect(isIdLikeName('r1', 'r1')).toBe(true)
  })

  it('a tidy app has no tips', () => {
    const clean: ReadabilityApp = {
      menu: [], rules: [{ id: 'r', name: 'Refresh the list every minute', when: {}, then: [] }],
      pages: [{ slug: 'home', title: 'Home', icon: 'house', layout: { widgets: [] }, filters: [{ id: 'status', label: 'Status', hidden: true, default: 'open' }] }],
    }
    expect(appReadabilityChecks(clean)).toEqual([])
  })
})
