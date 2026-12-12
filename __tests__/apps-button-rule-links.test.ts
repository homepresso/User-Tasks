/**
 * Button rules live in the Rules dialog (lib/apps/button-rule-links.ts):
 * a button's settings summarise its rules and deep-link to them; older
 * pages whose buttons carry their own steps keep working untouched, and
 * "Move into Rules" turns those steps into an ordinary rule that does the
 * same. Reordering / removing buttons re-points the rules that name them.
 */
import { describe, expect, it } from 'vitest'
import {
  buttonActionAsRuleActions, buttonLabelsOf, buttonName, canMoveToRules, derivedRulesOf, groupRules, ifPhrase, isDerivedRuleId, legacyRuleOf, moveButtonToRules, moveWithinGroup,
  newButtonRule, pageButtons, remapButtonRules, ruleCategory, ruleSentence, ruleSentenceText, rulesForButton, rulesLostByRemoving, silentRunRulesButtons, whenPhrase,
} from '@/lib/apps/button-rule-links'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { appRuleSchema, ruleMatches, type AppRule } from '@/lib/apps/rules'
import { normalisePageLayout, pageLayoutSchema } from '@/lib/apps/schema'
import { compileAppSpec } from '@/lib/apps/spec'
import { buttonRulesAllowed, presentLayout, type ObjectFacts } from '@/lib/apps/governance'

const WF = '22222222-2222-4222-8222-222222222222'

const btn = (label: string, action: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ label, style: 'primary', color: 'app', size: 'md', shape: 'rounded', icon_position: 'left', full_width: false, action, ...extra })

/** An older page: "Approve" starts a workflow at once (inputs + prompt + result reaction), "Open form" starts its start form, "Notify" runs rules. */
const oldLayout = {
  widgets: [
    {
      id: 'toolbar', type: 'actions', w: 12, h: 2, title: 'Toolbar',
      config: {
        layout: 'row', align: 'start', gap: 'md',
        buttons: [
          btn('Approve', {
            kind: 'start_workflow', workflow_id: WF, inputs: { ticket: '{{filter.ticket}}', note: '{{prompt.note}}' },
            prompt: { title: 'Approve', fields: [{ name: 'note', label: 'Note', kind: 'textarea', required: true }] },
            success_message: 'Approved',
            on_result: [{ when: { match: 'all', conditions: [{ column: 'result_code', operator: 'eq', value: 'over' }] }, message: 'Over capacity', tone: 'warning' }],
          }),
          btn('Start form', { kind: 'start_workflow', workflow_id: WF }, { open_mode: { mode: 'modal', width: 'md', motion: 'auto', resizable: true } }),
          btn('Notify', { kind: 'run_rules' }),
        ],
      },
    },
    { id: 'tickets', type: 'data_grid', w: 12, h: 6, title: 'Tickets', config: { columns: ['subject'] } },
  ],
  rules: [
    { id: 'rule_1', name: 'Notify clicked', enabled: true, when: { type: 'button_click', widget: 'toolbar', button: 2 }, then: [{ type: 'message', text: 'Sent', tone: 'success' }], on_error_actions: [] },
    { id: 'rule_2', name: 'Any toolbar button', enabled: true, when: { type: 'button_click', widget: 'toolbar', button: null }, then: [{ type: 'refresh', widgets: [] }], on_error_actions: [] },
    { id: 'rule_3', name: 'Row', enabled: true, when: { type: 'row_click', widget: 'tickets' }, then: [{ type: 'set_enabled', widget: 'toolbar', button: 2, enabled: false }], on_error_actions: [] },
  ],
}

describe('older specs keep working (no rewrite on read)', () => {
  it('a stored page with button steps and run_rules round-trips unchanged through the schema', () => {
    const parsed = pageLayoutSchema.parse(oldLayout)
    const normal = normalisePageLayout(oldLayout)
    expect(JSON.parse(JSON.stringify(normal))).toEqual(JSON.parse(JSON.stringify(parsed)))
    const buttons = (normal.widgets[0].config as { buttons: Array<{ action: { kind: string; inputs?: unknown } }> }).buttons
    expect(buttons.map((b) => b.action.kind)).toEqual(['start_workflow', 'start_workflow', 'run_rules'])
    expect(buttons[0].action.inputs).toEqual({ ticket: '{{filter.ticket}}', note: '{{prompt.note}}' })
    expect(normal.rules?.map((r) => r.id)).toEqual(['rule_1', 'rule_2', 'rule_3'])
  })

  it('the derived rule of a button with its own steps is still there, and shown read-only in Rules', () => {
    const page = normalisePageLayout(oldLayout)
    const derived = derivedRulesOf(page.widgets)
    expect(derived.map((r) => r.id)).toEqual(derivedButtonRules(page).map((r) => r.id))
    expect(derived).toHaveLength(1)
    expect(isDerivedRuleId(derived[0].id)).toBe(true)
    expect(isDerivedRuleId('rule_1')).toBe(false)
    expect(legacyRuleOf(page.widgets, 'toolbar', 0)?.id).toBe(derived[0].id)
    expect(legacyRuleOf(page.widgets, 'toolbar', 1)).toBeNull()
    expect(legacyRuleOf(page.widgets, 'toolbar', 2)).toBeNull()
  })
})

describe('buttons and their rules', () => {
  const page = normalisePageLayout(oldLayout)
  const rules = page.rules ?? []

  it('lists the page\'s buttons by label', () => {
    expect(buttonLabelsOf(page.widgets[0])).toEqual(['Approve', 'Start form', 'Notify'])
    expect(buttonLabelsOf(page.widgets[1])).toEqual([])
    expect(pageButtons(page.widgets).map((b) => `${b.widget}:${b.index}:${b.label}`)).toEqual(['toolbar:0:Approve', 'toolbar:1:Start form', 'toolbar:2:Notify'])
    expect(buttonName(page.widgets, 'toolbar', 2)).toBe('“Notify”')
    expect(buttonName(page.widgets, 'toolbar', 9)).toBe('button 10')
  })

  it('finds the rules of one button: its own, and those for any button', () => {
    const r = rulesForButton(rules, 'toolbar', 2)
    expect(r.exact.map((x) => x.id)).toEqual(['rule_1'])
    expect(r.shared.map((x) => x.id)).toEqual(['rule_2'])
    expect(rulesForButton(rules, 'toolbar', 0).exact).toEqual([])
  })

  it('"Add a rule for this button" creates a valid rule pre-filled with the button', () => {
    const rule = newButtonRule(page.widgets[0], 1, rules.map((r) => r.id))
    expect(appRuleSchema.safeParse(rule).success).toBe(true)
    expect(rule).toMatchObject({ id: 'rule_4', name: 'Start form clicked', enabled: true, when: { type: 'button_click', widget: 'toolbar', button: 1 }, then: [] })
    expect(ruleMatches(rule, { type: 'button_click', widget: 'toolbar', button: 1, payload: {} })).toBe(true)
    expect(ruleMatches(rule, { type: 'button_click', widget: 'toolbar', button: 0, payload: {} })).toBe(false)
  })
})

describe('Move into Rules', () => {
  const page = normalisePageLayout(oldLayout)

  it('only start-a-workflow buttons have steps to move', () => {
    expect(canMoveToRules({ kind: 'start_workflow' })).toBe(true)
    expect(canMoveToRules({ kind: 'run_rules' })).toBe(false)
    expect(moveButtonToRules(page.widgets, page.rules ?? [], 'toolbar', 2)).toBeNull()
    expect(moveButtonToRules(page.widgets, page.rules ?? [], 'tickets', 0)).toBeNull()
  })

  it('a button that started a workflow at once: the same steps as the derived rule, the button runs its rules, and the page still validates', () => {
    const derived = legacyRuleOf(page.widgets, 'toolbar', 0)!
    const moved = moveButtonToRules(page.widgets, page.rules ?? [], 'toolbar', 0)!
    expect(moved).not.toBeNull()
    const rule = moved.rules.find((r) => r.id === moved.id)!
    expect(rule.when).toEqual({ type: 'button_click', widget: 'toolbar', button: 0 })
    expect(rule.then).toEqual(derived.then)
    expect(rule.then.map((a) => a.type)).toContain('prompt')
    expect(rule.then.map((a) => a.type)).toContain('start_workflow')
    expect(appRuleSchema.safeParse(rule).success).toBe(true)
    const buttons = (moved.widgets[0].config as { buttons: Array<{ label: string; action: { kind: string } }> }).buttons
    expect(buttons[0]).toMatchObject({ label: 'Approve', action: { kind: 'run_rules' } })
    // Nothing derived any more: the explicit rule does it — exactly once.
    expect(derivedButtonRules({ widgets: moved.widgets }).filter((r) => r.when.button === 0)).toEqual([])
    const saved = pageLayoutSchema.safeParse({ ...oldLayout, widgets: moved.widgets, rules: moved.rules })
    expect(saved.success).toBe(true)
    // Round trip: the saved page reads back with the moved rule intact.
    const again = normalisePageLayout(JSON.parse(JSON.stringify({ ...oldLayout, widgets: moved.widgets, rules: moved.rules })))
    expect(again.rules?.find((r) => r.id === moved.id)?.then).toEqual(rule.then)
  })

  it('a button that opened the start form: a rule opening it the same way', () => {
    const b = (page.widgets[0].config as { buttons: Array<{ label: string; action: unknown; open_mode?: unknown }> }).buttons[1]
    expect(buttonActionAsRuleActions(b)).toEqual([{ type: 'open_target', target: { kind: 'workflow', workflow_id: WF }, open_mode: { mode: 'modal', width: 'md', motion: 'auto', resizable: true }, title: 'Start form' }])
    const moved = moveButtonToRules(page.widgets, page.rules ?? [], 'toolbar', 1)!
    expect(appRuleSchema.safeParse(moved.rules.at(-1)).success).toBe(true)
    const nb = (moved.widgets[0].config as { buttons: Array<Record<string, unknown>> }).buttons[1]
    expect(nb.action).toEqual({ kind: 'run_rules' })
    expect(nb.open_mode).toBeUndefined()
  })
})

describe('reordering and removing buttons re-points their rules', () => {
  const rules = normalisePageLayout(oldLayout).rules ?? []

  it('moves rules with their button', () => {
    // Notify (2) moves to the front: new order [2, 0, 1].
    const out = remapButtonRules(rules, 'toolbar', [2, 0, 1], 3)
    expect(out.find((r) => r.id === 'rule_1')?.when.button).toBe(0)
    expect(out.find((r) => r.id === 'rule_2')?.when.button).toBeNull()
    expect(out.find((r) => r.id === 'rule_3')?.then[0]).toMatchObject({ type: 'set_enabled', button: 0 })
  })

  it('removes the rules of a removed button (and its enable / disable actions)', () => {
    expect(rulesLostByRemoving(rules, 'toolbar', 2).map((r) => r.id)).toEqual(['rule_1'])
    const out = remapButtonRules(rules, 'toolbar', [0, 1], 3)
    expect(out.map((r) => r.id)).toEqual(['rule_2', 'rule_3'])
    expect(out.find((r) => r.id === 'rule_3')?.then).toEqual([])
  })

  it('leaves other widgets\' rules and an unchanged order alone', () => {
    expect(remapButtonRules(rules, 'other', [1, 0], 2)).toEqual(rules)
    expect(remapButtonRules(rules, 'toolbar', [0, 1, 2], 3)).toEqual(rules)
    // A rule naming a position past the old buttons (already dangling) is left as it is.
    expect(remapButtonRules(rules, 'toolbar', [1, 0], 2).find((r) => r.id === 'rule_1')?.when.button).toBe(2)
  })
})

describe('plain-language rules', () => {
  const page = normalisePageLayout(oldLayout)
  const ctx = { widgets: page.widgets, filters: [{ id: 'status', label: 'Status' }] }
  const rules = page.rules ?? []

  it('says when a rule runs', () => {
    expect(whenPhrase(rules[0].when, ctx)).toBe('“Notify” is clicked')
    expect(whenPhrase(rules[1].when, ctx)).toBe('any button in “Toolbar” is clicked')
    expect(whenPhrase({ type: 'button_click' }, ctx)).toBe('any button is clicked')
    expect(whenPhrase(rules[2].when, ctx)).toBe('a row in “Tickets” is clicked')
    expect(whenPhrase({ type: 'filter_changed', filter: 'status' }, ctx)).toBe('the “Status” filter changes')
    expect(whenPhrase({ type: 'timer', interval_s: 90 }, ctx)).toBe('every 90 seconds')
    expect(whenPhrase({ type: 'page_loaded' }, ctx)).toBe('the page loads')
  })

  it('says the conditions and the actions', () => {
    expect(ifPhrase(null)).toBeNull()
    expect(ifPhrase({ match: 'all', conditions: [{ column: 'event.label', operator: 'eq', value: 'Approve' }, { column: 'var.note', operator: 'is_set' }] } as AppRule['if'])).toBe('event.label equals Approve and var.note is not empty')
    expect(ifPhrase({ match: 'any', conditions: [{ column: 'var.a', operator: 'gt', value: '3' }, { column: 'var.b', operator: 'is_not_set' }] } as AppRule['if'])).toMatch(/ or /)
    expect(ruleSentence(rules[0], ctx)).toEqual({ when: '“Notify” is clicked', if: null, then: ['Message: Sent'] })
    expect(ruleSentenceText(rules[0], ctx)).toBe('When “Notify” is clicked, then Message: Sent.')
    expect(ruleSentenceText({ ...rules[0], then: [] }, ctx)).toBe('When “Notify” is clicked, then nothing yet.')
  })

  it('groups rules by trigger and filters them by category and text', () => {
    expect(ruleCategory('button_click')).toBe('buttons')
    expect(ruleCategory('row_click')).toBe('clicks')
    expect(ruleCategory('timer')).toBe('page')
    expect(ruleCategory('form_submitted')).toBe('data')
    const extra: AppRule = { ...rules[0], id: 'rule_9', name: 'Notify again' }
    const groups = groupRules([...rules, extra], ctx)
    expect(groups.map((g) => g.label)).toEqual(['When “Notify” is clicked', 'When any button in “Toolbar” is clicked', 'When a row in “Tickets” is clicked'])
    expect(groups[0].rules.map((r) => r.id)).toEqual(['rule_1', 'rule_9'])
    expect(groupRules(rules, ctx, { category: 'buttons' }).flatMap((g) => g.rules.map((r) => r.id))).toEqual(['rule_1', 'rule_2'])
    expect(groupRules(rules, ctx, { category: 'clicks' }).flatMap((g) => g.rules.map((r) => r.id))).toEqual(['rule_3'])
    expect(groupRules(rules, ctx, { query: 'tickets' }).flatMap((g) => g.rules.map((r) => r.id))).toEqual(['rule_3'])
    expect(groupRules(rules, ctx, { query: 'nothing like this' })).toEqual([])
  })

  it('moves a rule within its own group only', () => {
    const extra: AppRule = { ...rules[0], id: 'rule_9' }
    const list = [...rules, extra] // rule_1, rule_2, rule_3, rule_9 — rule_1 and rule_9 share a group
    expect(moveWithinGroup(list, 'rule_9', -1).map((r) => r.id)).toEqual(['rule_9', 'rule_2', 'rule_3', 'rule_1'])
    expect(moveWithinGroup(list, 'rule_1', -1).map((r) => r.id)).toEqual(list.map((r) => r.id))
    expect(moveWithinGroup(list, 'rule_2', 1).map((r) => r.id)).toEqual(list.map((r) => r.id))
  })
})

describe('who sees a "Run its rules" button (lib/apps/governance.ts)', () => {
  const facts = (perms: string[]): ObjectFacts => ({
    can: (p) => perms.includes(p), formGrants: new Set(),
    exists: { form: new Set(), workflow: new Set([WF]), data_table: new Set(), report: new Set() }, visibleReports: new Set(),
  })
  const page = normalisePageLayout(oldLayout)
  const moved = moveButtonToRules(page.widgets, page.rules ?? [], 'toolbar', 0)!
  const layout = { ...page, widgets: moved.widgets, rules: moved.rules }
  const labels = (l: { widgets: Array<{ id: string; config: unknown }> }) => ((l.widgets.find((w) => w.id === 'toolbar')?.config as { buttons?: Array<{ label: string; hidden_now?: boolean }> } | undefined)?.buttons ?? []).filter((b) => !b.hidden_now).map((b) => b.label)
  const START = ['workflows.view', 'workflows.activate']

  it('a moved "start a workflow" button is hidden exactly as before: from viewers, and from people who may not start it', () => {
    expect(labels(presentLayout(page, facts(START), 'viewer'))).toEqual(['Notify'])
    expect(labels(presentLayout(layout, facts(START), 'viewer'))).toEqual(['Notify'])
    expect(labels(presentLayout(page, facts([]), 'contributor'))).toEqual(['Notify'])
    expect(labels(presentLayout(layout, facts([]), 'contributor'))).toEqual(['Notify'])
    expect(labels(presentLayout(layout, facts(START), 'contributor'))).toEqual(['Approve', 'Start form', 'Notify'])
  })

  it('a button whose rules only show things stays for everyone', () => {
    expect(buttonRulesAllowed(layout.rules, 'toolbar', 2, facts([]), 'viewer')).toBe(true)
    expect(buttonRulesAllowed(layout.rules, 'toolbar', 0, facts([]), 'viewer')).toBe(false)
    expect(buttonRulesAllowed(layout.rules, 'toolbar', 0, facts(START), 'contributor')).toBe(true)
  })
})

describe('"Run its rules" buttons nothing reacts to (app-spec plan warning)', () => {
  const page = normalisePageLayout(oldLayout)
  it('a run_rules button with a rule of its own, or an any-button rule, is fine; without either it is reported', () => {
    expect(silentRunRulesButtons(page.widgets, page.rules ?? [])).toEqual([])
    const onlyRow = (page.rules ?? []).filter((r) => r.when.type !== 'button_click')
    expect(silentRunRulesButtons(page.widgets, onlyRow)).toEqual([{ widget: 'toolbar', index: 2, label: 'Notify' }])
    // An app rule for the button counts too; a switched-off rule doesn't.
    expect(silentRunRulesButtons(page.widgets, onlyRow, [(page.rules ?? [])[0]])).toEqual([])
    expect(silentRunRulesButtons(page.widgets, [{ ...(page.rules ?? [])[0], enabled: false }])).toHaveLength(1)
  })
})

describe('apps_plan (Agent / MCP) with button rules', () => {
  const spec = (rules: unknown[]) => ({ app: { name: 'Desk' }, pages: [{ title: 'Home', widgets: [{ type: 'actions', id: 'toolbar', config: { buttons: [{ label: 'Notify', action: { kind: 'run_rules' } }, { label: 'Approve', action: { kind: 'start_workflow', workflow_id: WF, inputs: { ticket: '{{var.ticket}}' } } }] } }], variables: [{ name: 'ticket', type: 'text' }], rules }] })

  it('a run_rules button with its rule compiles quietly; without one the plan warns with the fix; older button steps still compile', () => {
    const ok = compileAppSpec(spec([{ id: 'rule_1', when: { type: 'button_click', widget: 'toolbar', button: 0 }, then: [{ type: 'message', text: 'Sent', tone: 'success' }] }]), null)
    if (!ok.ok) throw new Error(ok.errors.join('\n'))
    expect(ok.compiled.warnings.join('\n')).not.toMatch(/no rule reacts to it/)
    const silent = compileAppSpec(spec([]), null)
    if (!silent.ok) throw new Error(silent.errors.join('\n'))
    expect(silent.compiled.warnings.join('\n')).toMatch(/button “Notify” \(toolbar, button 0\): it runs its rules, but no rule reacts to it/)
    const approve = (silent.compiled.doc.pages[0].layout.widgets[0].config as { buttons: Array<{ action: { kind: string; inputs?: unknown } }> }).buttons[1]
    expect(approve.action).toMatchObject({ kind: 'start_workflow', inputs: { ticket: '{{var.ticket}}' } })
  })
})

describe('tiles: the same button rules', () => {
  const tiles = { id: 'quick', type: 'tiles', title: 'Quick', config: { columns: 3, tiles: [
    { label: 'Report', action: { kind: 'open_report', report_id: WF } },
    { label: 'Ask IT', action: { kind: 'start_workflow', workflow_id: WF, inputs: { topic: '{{prompt.topic}}' }, prompt: { title: 'Ask IT', fields: [{ name: 'topic', label: 'Topic', kind: 'text', required: true }] } }, open_mode: { mode: 'modal', width: 'md', motion: 'auto', resizable: true } },
  ] } }
  const page = normalisePageLayout({ widgets: [{ ...tiles, w: 12, h: 3 }] })

  it('a tile that starts a workflow with inputs runs it at once (a derived rule, as a button does)', () => {
    const derived = derivedButtonRules(page)
    expect(derived).toHaveLength(1)
    expect(derived[0]).toMatchObject({ id: 'btn-quick-1', name: 'Ask IT (tile)', when: { type: 'button_click', widget: 'quick', button: 1 } })
    expect(derived[0].then.map((a) => a.type)).toEqual(expect.arrayContaining(['prompt', 'start_workflow']))
    expect(legacyRuleOf(page.widgets, 'quick', 1)?.id).toBe('btn-quick-1')
  })

  it('Move into Rules works for a tile too: same steps, the tile runs its rules, the page still validates', () => {
    const before = legacyRuleOf(page.widgets, 'quick', 1)!
    const moved = moveButtonToRules(page.widgets, [], 'quick', 1)!
    expect(moved).not.toBeNull()
    expect(moved.rules[0].then).toEqual(before.then)
    const t = (moved.widgets[0].config as { tiles: Array<Record<string, unknown>> }).tiles[1]
    expect(t).toMatchObject({ label: 'Ask IT', action: { kind: 'run_rules' } })
    expect(t.open_mode).toBeUndefined()
    expect(derivedButtonRules({ widgets: moved.widgets })).toEqual([])
    expect(pageLayoutSchema.safeParse({ widgets: moved.widgets, rules: moved.rules }).success).toBe(true)
  })
})

describe('app rules follow reordered / removed buttons too', () => {
  const appRule: AppRule = { id: 'app_1', name: 'Everywhere', enabled: true, when: { type: 'button_click', widget: 'toolbar', button: 1 }, then: [{ type: 'message', text: 'Hi', tone: 'info' }], on_error_actions: [] }
  it('the same remap applies to the app list', () => {
    expect(remapButtonRules([appRule], 'toolbar', [1, 0, 2], 3)[0].when.button).toBe(0)
    expect(remapButtonRules([appRule], 'toolbar', [0, 2], 3)).toEqual([])
  })
})
