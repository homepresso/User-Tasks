/**
 * Buttons keep their positions for every viewer (lib/apps/governance.ts):
 * a button someone may not see or use is sent as an inert placeholder (no
 * label, target or inputs), so "When button N is clicked" rules and the
 * rules a button's own steps imply line up in the browser and on the
 * server. The actions endpoint also checks the button a rule answers is one
 * this viewer gets: pressing button 1 can never run button 0's workflow.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/services/_shared', () => ({ audit: async () => undefined, serviceRoleClient: async () => ({}), dbError: (e: unknown) => e }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))

import { appActionDeps, runAppRuleAction } from '@/lib/services/app-rule-actions'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { HIDDEN_BUTTON, isHiddenButton, presentLayout, type ObjectFacts } from '@/lib/apps/governance'
import { normalisePageLayout } from '@/lib/apps/schema'
import type { ServiceContext } from '@/lib/services/context'

const WF_ADMIN = '11111111-1111-4111-8111-111111111111'
const WF_REQUEST = '22222222-2222-4222-8222-222222222222'
const WF_SECRET = '44444444-4444-4444-8444-444444444444'
const ADMINS = '33333333-3333-4333-8333-333333333333'

const btn = (label: string, action: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ label, style: 'primary', color: 'app', size: 'md', shape: 'rounded', icon_position: 'left', full_width: false, action, ...extra })
const saved = normalisePageLayout({
  widgets: [{
    id: 'bar', type: 'actions', w: 12, h: 2, config: {
      buttons: [
        // Button 0: admins only (a team), starts the admin workflow at once.
        btn('Reset everything', { kind: 'start_workflow', workflow_id: WF_ADMIN, inputs: { scope: 'all' } }, { visibility: { app_roles: [], teams: [ADMINS], roles: [] } }),
        // Button 1: anyone, starts the request workflow at once.
        btn('Request', { kind: 'start_workflow', workflow_id: WF_REQUEST, inputs: { what: 'access' } }),
        // Button 2: runs its rules — which start a workflow this person may not start.
        btn('Secret', { kind: 'run_rules' }),
      ],
    },
  }],
  rules: [{ id: 'rule_1', when: { type: 'button_click', widget: 'bar', button: 2 }, then: [{ type: 'start_workflow', workflow_id: WF_SECRET, inputs: {} }] }],
})

const START = ['workflows.view', 'workflows.activate']
const facts: ObjectFacts = { can: (p) => START.includes(p), formGrants: new Set(), visibleReports: new Set(), exists: { form: new Set(), workflow: new Set([WF_ADMIN, WF_REQUEST]), data_table: new Set(), report: new Set() } }
const contributor = { userId: 'u', teamIds: [] as string[], roleIds: [] as string[] }
const startWorkflow = vi.fn(async () => ({ mode: 'async', job_id: 'job-1' }))

beforeEach(() => {
  startWorkflow.mockClear()
  Object.assign(appActionDeps, {
    // As lib/services/apps.ts loadRuleForAction: the SAVED page's rules and the rules its buttons imply.
    loadRule: async (_c: ServiceContext, _a: string, _p: string | null, id: string) => {
      const rule = [...(saved.rules ?? []), ...derivedButtonRules(saved)].find((r) => r.id === id)
      if (!rule) throw Object.assign(new Error('That rule does not exist'), { status: 404 })
      return { db: {}, app: { id: 'app-1', name: 'Desk' }, page: { id: 'page-1', title: 'Home' }, role: 'contributor', viewer: contributor, rule, layout: { widgets: saved.widgets, rules: saved.rules ?? [] } }
    },
    facts: async () => facts,
    startWorkflow,
    rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
    cache: async () => null,
  })
})

const ctx = { supabase: {} as never, tenantId: 't', actorId: '77777777-7777-4777-8777-777777777777', permissions: new Set(START), authKind: 'session', source: 'ui' } as unknown as ServiceContext
const press = (ruleId: string, key: string) => runAppRuleAction(ctx, 'app-1', { page: 'home', rule_id: ruleId, path: 'then.0', values: {}, idempotency_key: key })

describe('hidden buttons keep their place', () => {
  const shown = presentLayout(saved, facts, 'contributor', contributor)
  const buttons = (shown.widgets[0].config as { buttons: Array<Record<string, unknown>> }).buttons

  it('a hidden button is an inert placeholder at its position: nothing of the real one is sent', () => {
    expect(buttons).toHaveLength(3)
    expect(buttons[0]).toEqual(HIDDEN_BUTTON)
    expect(isHiddenButton(buttons[0])).toBe(true)
    expect(buttons[1]).toMatchObject({ label: 'Request', action: { workflow_id: WF_REQUEST } })
    expect(isHiddenButton(buttons[2])).toBe(true) // its rule starts a workflow this person may not start
    const payload = JSON.stringify(shown.widgets)
    expect(payload).not.toContain(WF_ADMIN)
    expect(payload).not.toContain('Reset everything')
    expect(payload).not.toContain('Secret')
  })

  it('the browser and the server name the same rule for the same button', () => {
    const browser = derivedButtonRules(shown).map((r) => r.id)
    const server = derivedButtonRules(saved).map((r) => r.id)
    expect(browser).toEqual(['btn-bar-1'])
    expect(server).toContain('btn-bar-1')
    const atBrowser = derivedButtonRules(shown).find((r) => r.id === 'btn-bar-1')!
    const atServer = derivedButtonRules(saved).find((r) => r.id === 'btn-bar-1')!
    expect(atBrowser.then[0]).toMatchObject({ type: 'start_workflow', workflow_id: WF_REQUEST })
    expect(atServer.then[0]).toMatchObject({ type: 'start_workflow', workflow_id: WF_REQUEST })
  })
})

describe('the actions endpoint checks the button a rule answers', () => {
  it('pressing button 1 starts button 1’s workflow', async () => {
    await press('btn-bar-1', 'key-press-1')
    expect(startWorkflow).toHaveBeenCalledTimes(1)
    expect(startWorkflow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workflow_id: WF_REQUEST }))
  })

  it('a contributor can never trigger button 0’s workflow (a team-only button), even though they could start that workflow', async () => {
    await expect(press('btn-bar-0', 'key-press-0')).rejects.toMatchObject({ code: 'forbidden' })
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('a "Run its rules" button they don’t get runs nothing', async () => {
    await expect(press('rule_1', 'key-press-2')).rejects.toMatchObject({ code: 'forbidden' })
    expect(startWorkflow).not.toHaveBeenCalled()
  })
})
