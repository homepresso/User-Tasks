import { describe, expect, it, vi } from 'vitest'
import {
  applyOptimisticOp, backgroundBlocked, hasOptimistic, isPending, mapOptimisticTemplates, optimisticSchema, optimisticWidgets, resolveOptimistic,
  rowMatches, runFailure, runsInBackground, suggestTargets, type OptimisticOp,
} from '@/lib/apps/optimistic'
import { derivedButtonRules, workflowActions } from '@/lib/apps/button-rules'
import { derivedReplyRules, replyInBackground } from '@/lib/apps/conversation-reply'
import { actionButtonSchema, conversationReplySchema, rowActionSchema } from '@/lib/apps/schema'
import { appRuleSchema, runRules, type AppRule, type EngineEnv, type RuleOutcome } from '@/lib/apps/rules'

const WF = '22222222-2222-4222-8222-222222222222'

describe('optimistic config', () => {
  it('parses one change or a list; templates resolve; inserted rows get pending ids', () => {
    const c = optimisticSchema.parse({ insert: { widget: 'tickets', row: { subject: '{{prompt.subject}}', status: 'open' } }, update: [{ widget: 'grid', key: '{{row._id}}', set: { status: 'banned' } }], remove: { widget: 'grid', key: '{{row._id}}' }, vars: { t_status: 'resolved' } })
    expect(hasOptimistic(c)).toBe(true)
    expect(optimisticWidgets(c)).toEqual(['tickets', 'grid'])
    const scope: Record<string, string> = { '{{prompt.subject}}': 'Refund', '{{row._id}}': 'u1' }
    const r = resolveOptimistic(c, (t) => scope[t] ?? t, 'k1')
    expect(r.ops).toEqual([
      { kind: 'insert', widget: 'tickets', id: 'pending-k1-0', row: { subject: 'Refund', status: 'open' }, position: 'start' },
      { kind: 'update', widget: 'grid', key: 'u1', key_field: null, set: { status: 'banned' } },
      { kind: 'remove', widget: 'grid', key: 'u1', key_field: null },
    ])
    expect(r.vars).toEqual({ t_status: 'resolved' })
    expect(optimisticSchema.safeParse({ update: { widget: 'g', set: {} } }).success).toBe(false) // a key is required
    expect(optimisticSchema.safeParse({ insert: { widget: 'g', row: {}, evil: 1 } }).success).toBe(false)
    expect(hasOptimistic({})).toBe(false)
  })

  it('an empty key never changes a row', () => {
    const r = resolveOptimistic({ remove: { widget: 'g', key: '{{row._id}}' } }, () => '', 'k')
    expect(r.ops).toEqual([])
  })

  it('rows match by id, then _id / id, or exactly key_field', () => {
    expect(rowMatches('r1', {}, 'r1')).toBe(true)
    expect(rowMatches('x', { _id: 'u1' }, 'u1')).toBe(true)
    expect(rowMatches('x', { linkId: 'L1' }, 'L1')).toBe(false)
    expect(rowMatches('x', { linkId: 'L1' }, 'L1', 'linkId')).toBe(true)
  })

  it('templates are rewritten for row actions and replies', () => {
    const m = mapOptimisticTemplates({ update: { widget: 'g', key: '{{row._id}}', set: { a: '{{row.x}}' } } }, (t) => t.replace('row.', 'event.row.'))
    expect(m).toEqual({ update: { widget: 'g', key: '{{event.row._id}}', set: { a: '{{event.row.x}}' } } })
  })
})

describe('applying a change to widget data', () => {
  const grid = { type: 'data_grid', rows: [{ id: 'a', data: { _id: 'a', status: 'active' }, updated_at: null }, { id: 'b', data: { _id: 'b', status: 'active' }, updated_at: null }], total: 2 }
  const ins: OptimisticOp = { kind: 'insert', widget: 'g', id: 'pending-1', row: { status: 'new' }, position: 'start' }
  const upd: OptimisticOp = { kind: 'update', widget: 'g', key: 'b', key_field: null, set: { status: 'banned' } }
  const rem: OptimisticOp = { kind: 'remove', widget: 'g', key: 'a', key_field: null }

  it('grids: insert (pending, first, total + 1), update (pending, new values), remove (total − 1)', () => {
    const i = applyOptimisticOp(grid, ins) as typeof grid
    expect(i.rows[0]).toMatchObject({ id: 'pending-1', data: { status: 'new' }, __pending: 'insert' })
    expect(i.total).toBe(3)
    const u = applyOptimisticOp(grid, upd) as typeof grid
    expect(u.rows[1]).toMatchObject({ id: 'b', data: { status: 'banned' }, __pending: 'update' })
    expect(isPending(u.rows[1])).toBe(true)
    expect(isPending(u.rows[0])).toBe(false)
    const r = applyOptimisticOp(grid, rem) as typeof grid
    expect(r.rows.map((x) => x.id)).toEqual(['b'])
    expect(r.total).toBe(1)
    // A key no row has: the same object (nothing to re-render).
    expect(applyOptimisticOp(grid, { ...upd, key: 'zzz' })).toBe(grid)
    expect(grid.rows[1].data.status).toBe('active') // never mutated
  })

  it('card views map a changed record through the template (when given)', () => {
    const cards = { type: 'card_view', cards: [{ id: 'c1', title: 'Pottery', badge: 'Listed', values: { title: 'Pottery', state: 'Listed' }, row: { _id: 'c1' } }], total: 1 }
    const card = vi.fn((rec: Record<string, unknown>, id: string) => ({ id, title: String(rec.title), badge: String(rec.state) }))
    const u = applyOptimisticOp(cards, { kind: 'update', widget: 'c', key: 'c1', key_field: null, set: { state: 'Unlisted' } }, { card }) as typeof cards
    expect(u.cards[0]).toMatchObject({ id: 'c1', badge: 'Unlisted', __pending: 'update' })
    expect(card).toHaveBeenCalledWith(expect.objectContaining({ title: 'Pottery', state: 'Unlisted' }), 'c1')
    const noTemplate = applyOptimisticOp(cards, { kind: 'update', widget: 'c', key: 'c1', key_field: null, set: { state: 'Off' } }) as typeof cards
    expect(noTemplate.cards[0].values.state).toBe('Off')
  })

  it('conversations, filtered lists, record details', () => {
    const conv = { type: 'conversation', items: [{ id: 'm1', body: 'hi', side: 'left' }] }
    const c = applyOptimisticOp(conv, { kind: 'insert', widget: 'x', id: 'p1', row: { body: 'Thanks!', sender: 'Ann' }, position: 'end' }, { now: () => 'NOW' }) as { items: Array<Record<string, unknown>> }
    expect(c.items[1]).toMatchObject({ id: 'p1', body: 'Thanks!', sender: 'Ann', side: 'right', at: 'NOW', __pending: 'insert' })
    const list = { type: 'filtered_list', items: [{ id: 'i1', title: 'A', row: { _id: 'i1' } }], total: 1 }
    expect((applyOptimisticOp(list, { kind: 'remove', widget: 'x', key: 'i1', key_field: null }) as typeof list).items).toEqual([])
    const rec = { type: 'record_details', sections: [{ title: null, fields: [{ key: 'status', label: 'Status', value: 'open' }, { key: 'subject', label: 'S', value: 'x' }] }], published: { t_status: 'open', status: 'open' } }
    const r = applyOptimisticOp(rec, { kind: 'update', widget: 'd', key: 't1', key_field: null, set: { status: 'resolved' } }) as typeof rec
    expect(r.sections[0].fields[0].value).toBe('resolved')
    expect(r.published.status).toBe('resolved')
    // A published record (var.u from publish { u: { path: ".", as: "record" } }): its changed fields, so show_if over var.u.isActive flips at once.
    const user = { type: 'record_details', sections: [], published: { u: JSON.stringify({ _id: 'u1', isActive: true, fullName: 'Ann' }) } }
    const banned = applyOptimisticOp(user, { kind: 'update', widget: 'd', key: 'u1', key_field: null, set: { isActive: false } }) as typeof user
    expect(JSON.parse(banned.published.u)).toEqual({ _id: 'u1', isActive: false, fullName: 'Ann' })
    // Not a row widget: untouched.
    const metric = { type: 'metric', value: 3 }
    expect(applyOptimisticOp(metric, ins)).toBe(metric)
  })
})

describe('outcomes and background defaults', () => {
  it('a run fails when it failed or the workflow said no (result_ok false)', () => {
    expect(runFailure({ status: 'completed', result_ok: true })).toBeNull()
    expect(runFailure({ status: 'failed', error: 'Firebase 500' })).toBe('Firebase 500')
    expect(runFailure({ status: 'completed', result_ok: 'false', result_message: 'Already banned' })).toBe('Already banned')
    expect(runFailure({ status: 'completed', result_ok: false })).toMatch(/didn/)
    expect(runFailure({ status: 'waiting' })).toBeNull()
  })

  it('optimistic without an explicit wait runs in the background; wait / reveal / open page / confirm wait', () => {
    const o = { update: { widget: 'g', key: '{{row._id}}', set: { a: '1' } } }
    expect(runsInBackground({ optimistic: o })).toBe(true)
    expect(runsInBackground({ optimistic: o, wait: true })).toBe(false)
    expect(runsInBackground({ optimistic: o, run: 'wait' })).toBe(false)
    expect(runsInBackground({ run: 'background' })).toBe(true)
    expect(runsInBackground({})).toBe(false)
    expect(runsInBackground({ run: 'background', on_result: [{ reveal: { variable: 'key' } }] })).toBe(false)
    expect(backgroundBlocked({ run: 'background', on_result: [{ reveal: { variable: 'key' } }] })).toMatch(/secret/)
    expect(runsInBackground({ optimistic: o, on_result: [{ open_page: { page_slug: 'ticket' } }] })).toBe(false)
  })

  it('builder suggestion: widgets reading the same source as the clicked grid', () => {
    const widgets = [{ id: 'g', type: 'data_grid', config: { reference_id: 'R1' } }, { id: 'k', type: 'metric', config: { reference_id: 'R1' } }, { id: 'd', type: 'record_details', config: { reference_id: 'R1' } }, { id: 'o', type: 'data_grid', config: { reference_id: 'R2' } }]
    expect(suggestTargets(widgets, { widget: 'g' }).map((w) => w.id)).toEqual(['g', 'd'])
  })
})

describe('derived rules: buttons, row actions and replies in the background', () => {
  const std = { result_variables: ['result_ok', 'result_message'], on_result: [{ when: { match: 'all', conditions: [{ column: 'result.result_ok', operator: 'eq', value: 'false' }] }, message: '{{result.result_message}}', tone: 'danger' }] }

  it('a button with optimistic: start run "background" with the result flags, optimistic + pending message on the start, messages gated on the final result', () => {
    const b = actionButtonSchema.parse({ label: 'Ban user', action: { kind: 'start_workflow', workflow_id: WF, inputs: { uid: '{{filter.user}}' }, ...std, success_message: 'User banned', optimistic: { vars: { banned: 'true' } }, pending_message: 'Banning…' } })
    const then = workflowActions(b.action, b.label, 0)
    expect(then[0]).toMatchObject({ type: 'start_workflow', run: 'background', optimistic: { vars: { banned: 'true' } }, pending_message: 'Banning…' })
    expect(then[0].wait).toBeUndefined()
    expect(then[0].result_variables).toEqual(expect.arrayContaining(['result_ok', 'result_message']))
    const success = then.find((a) => a.tone === 'success')
    // Not failed, and result_ok not explicitly false (unset counts as fine — explicitResultCondition).
    expect(success.when.conditions).toEqual(expect.arrayContaining([{ column: 'results.0.status', operator: 'neq', value: 'failed' }, { match: 'any', conditions: [{ column: 'results.0.result_ok', operator: 'is_not_set', value: undefined }, { column: 'results.0.result_ok', operator: 'neq', value: 'false' }] }]))
    // Its own refusal reaction is kept (no second automatic one).
    expect(then.filter((a) => a.tone === 'danger' && a.text === '{{result.result_message}}')).toHaveLength(1)
    expect(then.filter((a) => a.text === '{{results.0.result_message}}')).toHaveLength(0)
    expect(then.at(-1)).toEqual({ type: 'refresh', widgets: [] })
  })

  it('run background without its own refusal reaction gets the result_message toast', () => {
    const then = workflowActions({ kind: 'start_workflow', workflow_id: WF, inputs: { a: '1' }, run: 'background' }, 'Go', 0)
    expect(then.some((a) => a.text === '{{results.0.result_message}}' && JSON.stringify(a.when).includes('"results.0.result_ok","operator":"is_set"'))).toBe(true)
  })

  it('the reveal keeps waiting (and a re-run after confirm never runs in the background)', () => {
    const then = workflowActions({ kind: 'start_workflow', workflow_id: WF, inputs: { a: '1' }, run: 'background', optimistic: { insert: { widget: 'keys', row: { name: 'k' } } }, on_result: [{ when: { match: 'all', conditions: [{ column: 'result.status', operator: 'neq', value: 'failed' }] }, reveal: { variable: 'new_key' } }] }, 'New key', 0)
    expect(then[0]).toMatchObject({ type: 'start_workflow', wait: true })
    expect(then[0].run).toBeUndefined()
    expect(then.some((a) => a.type === 'reveal_secret' && a.run_id === '{{results.0.run_id}}')).toBe(true)
  })

  it('row actions: optimistic tokens read the clicked row', () => {
    const r = rowActionSchema.parse({ label: 'Delete', inline: true, action: { kind: 'start_workflow', workflow_id: WF, inputs: { class_id: '{{row._id}}' }, optimistic: { remove: { widget: 'cl_active', key: '{{row._id}}' } } } })
    const rules = derivedButtonRules({ widgets: [{ id: 'cl_active', type: 'data_grid', config: { row_actions: [r] } }] })
    const start = (rules[0].then as Array<Record<string, unknown>>).find((a) => a.type === 'start_workflow')!
    expect(start).toMatchObject({ run: 'background', inputs: { class_id: '{{event.row._id}}' }, optimistic: { remove: { widget: 'cl_active', key: '{{event.row._id}}' } } })
  })

  it('a reply runs in the background while optimistic (default), waits with run "wait"; its own optimistic changes read reply tokens', () => {
    const reply = conversationReplySchema.parse({ action: { kind: 'start_workflow', workflow_id: WF, inputs: { text: '{{reply.text}}' }, optimistic: { update: { widget: 'details', key: '{{filter.ticket}}', set: { last_reply: '{{reply.text}}' } } } } })
    expect(replyInBackground(reply)).toBe(true)
    const [rule] = derivedReplyRules({ id: 'conv', type: 'conversation', config: { reply } })
    expect(rule.then[1]).toMatchObject({ type: 'start_workflow', run: 'background', pending_message: '', optimistic: { update: { set: { last_reply: '{{prompt.reply_text}}' } } } })
    const waits = conversationReplySchema.parse({ run: 'wait', action: { kind: 'start_workflow', workflow_id: WF, inputs: {} } })
    expect(derivedReplyRules({ id: 'conv', type: 'conversation', config: { reply: waits } })[0].then[1]).toMatchObject({ wait: true })
  })
})

describe('the rule engine: optimistic changes and background runs', () => {
  const rule = (then: unknown[]): AppRule => appRuleSchema.parse({ id: 'r', when: { type: 'button_click' }, then })
  const env = (over: Partial<EngineEnv>, log: string[]): EngineEnv => ({
    scope: () => ({ param: {}, var: {}, sys: { now: '' }, filter: {} }) as never,
    setVariable: () => ({ changed: false }),
    runClient: async (a) => { log.push(`client:${a.type}:${(a as { text?: string }).text ?? ''}`); return null },
    runServer: async () => { log.push('server'); return { started: true, run_id: 'run-1', status: 'completed' } },
    ...over,
  })
  const handle = (log: string[]) => ({ done: () => log.push('opt:done'), fail: (m: string) => log.push(`opt:fail:${m}`) })

  it('background: the event returns at once; the rest runs with the finished run as the result', async () => {
    const log: string[] = []
    let finish: (v: unknown) => void = () => undefined
    const r = rule([
      { type: 'start_workflow', workflow_id: WF, run: 'background', optimistic: { vars: { x: '1' } } },
      { type: 'message', text: 'done {{results.0.result_message}}', when: { match: 'all', conditions: [{ column: 'results.0.status', operator: 'neq', value: 'failed' }] } },
    ])
    const e = env({
      optimistic: () => (log.push('opt:apply'), handle(log)),
      runServer: async () => { log.push('server'); return { started: true, background: true, run_id: 'run-1', ticket: 't' } },
      awaitRun: () => new Promise((res) => { finish = res }),
    }, log)
    const outcomes: RuleOutcome[] = []
    await runRules([r], { type: 'button_click', payload: {} }, e, 0, outcomes)
    expect(log).toEqual(['opt:apply', 'server'])
    expect(outcomes[0]).toMatchObject({ outcome: 'ok', results: [{ background: true, run_id: 'run-1' }] })
    expect(outcomes[0].settled).toBeInstanceOf(Promise)
    finish({ started: true, status: 'completed', run_id: 'run-1', result_ok: true, result_message: 'Banned' })
    const final = await outcomes[0].settled!
    expect(log).toEqual(['opt:apply', 'server', 'opt:done', 'client:message:done {{results.0.result_message}}'])
    expect(final.results[0]).toMatchObject({ status: 'completed', result_message: 'Banned' })
  })

  it('rolls back when the run fails, when result_ok is false, or when the action is refused', async () => {
    for (const final of [{ status: 'failed', error: 'Boom' }, { status: 'completed', result_ok: 'false', result_message: 'Already banned' }]) {
      const log: string[] = []
      const r = rule([{ type: 'start_workflow', workflow_id: WF, run: 'background', optimistic: { vars: { x: '1' } } }])
      const outcomes: RuleOutcome[] = []
      await runRules([r], { type: 'button_click', payload: {} }, env({ optimistic: () => handle(log), runServer: async () => ({ background: true, ticket: 't', run_id: 'r' }), awaitRun: async () => final }, log), 0, outcomes)
      await outcomes[0].settled
      expect(log).toEqual([`opt:fail:${final.status === 'failed' ? 'Boom' : 'Already banned'}`])
    }
    // Refused (403, rate limited): rolled back at once, the rule's error path runs.
    const log: string[] = []
    const r = rule([{ type: 'start_workflow', workflow_id: WF, run: 'background', optimistic: { vars: { x: '1' } } }])
    const outcomes: RuleOutcome[] = []
    await runRules([r], { type: 'button_click', payload: {} }, env({ optimistic: () => handle(log), runServer: async () => { throw new Error('Your app role is read-only') } }, log), 0, outcomes)
    expect(log).toEqual(['opt:fail:Your app role is read-only'])
    expect(outcomes[0]).toMatchObject({ outcome: 'error' })
  })

  it('waited writes settle optimistic changes when they return', async () => {
    const log: string[] = []
    const r = rule([{ type: 'start_workflow', workflow_id: WF, wait: true, optimistic: { vars: { x: '1' } } }])
    await runRules([r], { type: 'button_click', payload: {} }, env({ optimistic: () => handle(log), runServer: async () => ({ status: 'completed', result_ok: false, result_message: 'No' }) }, log))
    expect(log).toEqual(['opt:fail:No'])
    const ok: string[] = []
    await runRules([rule([{ type: 'table_update', table_id: WF, row_id: 'x', values: {}, optimistic: { vars: { x: '1' } } }])], { type: 'button_click', payload: {} }, env({ optimistic: () => handle(ok), runServer: async () => ({ id: 'x' }) }, ok))
    expect(ok).toEqual(['opt:done'])
  })

  it('a background start inside a confirm waits for the run there (no detach)', async () => {
    const log: string[] = []
    const r = rule([{ type: 'confirm', title: 'Sure?', then: [{ type: 'start_workflow', workflow_id: WF, run: 'background' }, { type: 'message', text: 'after' }] }])
    const outcomes: RuleOutcome[] = []
    await runRules([r], { type: 'button_click', payload: {} }, env({
      runClient: async (a) => { log.push(`client:${a.type}`); return a.type === 'confirm' ? true : null },
      runServer: async () => ({ background: true, ticket: 't', run_id: 'r' }),
      awaitRun: async () => { log.push('awaited'); return { status: 'completed' } },
    }, log), 0, outcomes)
    expect(log).toEqual(['client:confirm', 'awaited', 'client:message'])
    expect(outcomes[0].settled).toBeUndefined()
  })

  it('run_finished narrows by the starting widget and button', async () => {
    const r = appRuleSchema.parse({ id: 'f', when: { type: 'run_finished', widget: 'acts', button: 2 }, then: [{ type: 'message', text: 'finished {{event.status}}' }] })
    const log: string[] = []
    await runRules([r], { type: 'run_finished', widget: 'acts', button: 1, payload: { status: 'completed' } }, env({}, log))
    expect(log).toEqual([])
    await runRules([r], { type: 'run_finished', widget: 'acts', button: 2, payload: { status: 'completed' } }, env({}, log))
    expect(log).toEqual(['client:message:finished {{event.status}}'])
  })
})
