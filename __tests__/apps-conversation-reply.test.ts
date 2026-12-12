/**
 * The conversation widget's reply box (conversation.reply —
 * lib/apps/conversation-reply.ts, components/apps/message-composer.tsx,
 * components/apps/widgets/conversation-reply-box.tsx): the spec, the rules
 * derived from the saved page (the governed rule-action path), authz
 * (viewers can't send, contributors can), the server-side input mapping
 * (the browser can't change the workflow or the inputs), prompt-value
 * checks, the engine run with the box's answers and its outcome (sent /
 * not sent: the draft is kept), presentation, Enter to send and show_if.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- test stubs */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'

const audit = vi.fn(async () => undefined)
vi.mock('@/lib/services/_shared', () => ({ audit: (...a: unknown[]) => audit(...(a as [])), serviceRoleClient: async () => ({}), dbError: (e: unknown) => e }))
vi.mock('@/lib/services/data-tables', () => ({ getDataTable: async () => ({}), upsertRows: async () => [{ row_id: '99999999-9999-4999-8999-999999999999', row: { data: {} } }], updateRow: async () => ({}) }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { derivedButtonRules } from '@/lib/apps/button-rules'
import { derivedReplyRules, replyAnswers, replyRuleId, replySent, replyTemplate, replyTextHtml, replyVariants } from '@/lib/apps/conversation-reply'
import { appActionDeps, runAppRuleAction } from '@/lib/services/app-rule-actions'
import { conditionsMet, ruleMatches, runRules, resolveSlots, TRIGGER_LABELS, type AppRule, type RuleOutcome } from '@/lib/apps/rules'
import { presentLayout, widgetBindings, type ObjectFacts } from '@/lib/apps/governance'
import { widgetsRaising } from '@/lib/apps/widget-events'
import { MessageComposer, sendsOnKey } from '@/components/apps/message-composer'
import type { ServiceContext } from '@/lib/services/context'

const WF = '964f3a61-3009-4beb-a69b-d80fcb06c98c'
const WF2 = '22222222-2222-4222-8222-222222222222'
const T = '33333333-3333-4333-8333-333333333333'
const schema = (WIDGET_CONFIG_SCHEMAS as any).conversation

const replyConfig = (over: Record<string, unknown> = {}) => ({
  placeholder: 'Write a reply…', max_length: 50,
  action: { kind: 'start_workflow', workflow_id: WF, inputs: { action: 'reply', ticket_id: '{{filter.ticket}}', reply_text: '{{reply.text}}', actor_email: '{{sys.user.email}}' } },
  extra_actions: [
    { label: 'Reply and resolve', action: { kind: 'start_workflow', workflow_id: WF, inputs: { action: 'reply_resolve', ticket_id: '{{filter.ticket}}', reply_text: '{{reply.text}}' } } },
    { label: 'Reply and close', action: { kind: 'start_workflow', workflow_id: WF, inputs: { action: 'close', ticket_id: '{{filter.ticket}}', reply_text: '{{reply.text}}' } } },
  ],
  show_if: { match: 'all', conditions: [{ column: 'var.t_status', operator: 'neq', value: 'closed' }] },
  ...over,
})
const parse = (reply: unknown) => schema.parse({ reference_id: '0d2bd44a-89fd-41ec-a470-35c6afebf46d', results_path: 'messages', reply })
const layoutOf = (reply: unknown) => ({ widgets: [{ id: 'conversation-1', type: 'conversation', w: 7, h: 10, config: parse(reply) }] })

describe('spec', () => {
  it('parses a reply box with defaults; rejects a 4th extra action, unknown keys and files that upload elsewhere', () => {
    const c = parse(replyConfig())
    expect(c.reply).toMatchObject({ enabled: true, input: 'text', send_on_enter: true, optimistic: true, max_length: 50 })
    expect(() => parse(replyConfig({ extra_actions: Array.from({ length: 4 }, () => ({ label: 'x', action: { kind: 'start_workflow', workflow_id: WF, inputs: {} } })) }))).toThrow()
    expect(() => parse(replyConfig({ colour: 'red' }))).toThrow()
    expect(() => parse(replyConfig({ input: 'markdown' }))).toThrow()
    expect(() => parse(replyConfig({ attachments: { input: 'files' }, extra_actions: [{ label: 'Other', action: { kind: 'start_workflow', workflow_id: WF2, inputs: { f: '{{reply.files}}' } } }] }))).toThrow(/Send workflow/)
    expect(() => parse(replyConfig({ attachments: { input: 'reply_text' } }))).toThrow()
    expect(() => parse({ action: { kind: 'table_create', table_id: T, values: {} }, attachments: { input: 'files' } })).toThrow(/Attachments/)
    // failed_when operators each have an opposite.
    expect(() => parse(replyConfig({ on_result: { failed_when: { conditions: [{ column: 'result.x', operator: 'contains', value: 'a' }] } } }))).toThrow()
    expect(parse({ action: { kind: 'table_create', table_id: T, values: { body: '{{reply.text}}' } } }).reply.action.kind).toBe('table_create')
  })

  it('reply_sent is a trigger the conversation widget raises', () => {
    expect(TRIGGER_LABELS.reply_sent).toBeTruthy()
    expect(widgetsRaising('reply_sent')).toEqual(['conversation'])
  })
})

describe('derived rules (the governed rule-action path)', () => {
  it('Send and each extra action derive a page rule with a stable id; the box’s values are prompt values', () => {
    const rules = derivedButtonRules(layoutOf(replyConfig()))
    expect(rules.map((r) => r.id)).toEqual(['rep-conversation-1-0', 'rep-conversation-1-1', 'rep-conversation-1-2'])
    const send = rules[0] as any
    expect(send.when).toEqual({ type: 'reply_sent', widget: 'conversation-1', button: 0 })
    expect(send.then[0]).toMatchObject({ type: 'prompt', fields: [{ name: 'reply_text', kind: 'textarea', max_length: 50 }, { name: 'reply_html', kind: 'rich_text', output: 'html', max_length: 50 }] })
    expect(send.then[1]).toMatchObject({ type: 'start_workflow', workflow_id: WF, run: 'background', inputs: { action: 'reply', reply_text: '{{prompt.reply_text}}', ticket_id: '{{filter.ticket}}' } })
    expect((rules[1] as any).then[1].inputs.action).toBe('reply_resolve')
    // Off, or no workflow picked yet: nothing derived.
    expect(derivedReplyRules(layoutOf({ ...replyConfig(), enabled: false }).widgets[0])).toEqual([])
    expect(derivedReplyRules(layoutOf({ ...replyConfig(), action: { kind: 'start_workflow', workflow_id: '00000000-0000-4000-8000-000000000000', inputs: {} }, extra_actions: [] }).widgets[0])).toEqual([])
  })

  it('reply tokens, including inside expressions and the files token', () => {
    expect(replyTemplate('{{reply.text}} / {{ reply.html }} / {{reply.files}}', 'attachments')).toBe('{{prompt.reply_text}} / {{prompt.reply_html}} / {{prompt.attachments}}')
    expect(replyTemplate('{{=UPPER(reply.text)}}', null)).toBe('{{=UPPER(prompt.reply_text)}}')
    expect(replyTemplate('{{reply.files}}', null)).toBe('')
    expect(replyTextHtml('Hi <b>\n\nthere\nyou')).toBe('<p>Hi &lt;b&gt;</p><p>there<br>you</p>')
  })

  it('ruleMatches picks the variant by index', () => {
    const [send, resolve] = derivedButtonRules(layoutOf(replyConfig()))
    const e = { type: 'reply_sent' as const, widget: 'conversation-1', button: 1, payload: {} }
    expect(ruleMatches(send, e)).toBe(false)
    expect(ruleMatches(resolve, e)).toBe(true)
  })
})

/* ── Server: authz and the input mapping ─────────────────────────────── */

const ctx = (perms: string[]): ServiceContext => ({ supabase: {} as never, tenantId: 'tenant-a', actorId: '77777777-7777-4777-8777-777777777777', permissions: new Set(perms), authKind: 'session', source: 'ui' } as ServiceContext)
let role: 'editor' | 'contributor' | 'viewer' = 'contributor'
const facts = (perms: Set<string>): ObjectFacts => ({
  can: (p) => perms.has(p), formGrants: new Set(), visibleReports: new Set(),
  exists: { form: new Set(), workflow: new Set([WF, WF2]), data_table: new Set([T]), report: new Set(), reference: new Set() },
} as ObjectFacts)
const startWorkflow = vi.fn(async (..._a: unknown[]) => ({ run_id: 'run-1', status: 'completed' }))
const cache = new Map<string, string>()
const saved = layoutOf(replyConfig())

beforeEach(() => {
  role = 'contributor'; cache.clear(); startWorkflow.mockClear()
  Object.assign(appActionDeps, {
    // As loadRuleForAction: the SAVED page's rules, derived ones included.
    loadRule: async (_c: ServiceContext, _a: string, _page: string | null, id: string) => {
      const rule = derivedButtonRules(saved).find((r) => r.id === id)
      if (!rule) throw Object.assign(new Error('That rule does not exist'), { status: 404, code: 'not_found' })
      return { db: {}, app: { id: 'app-1', name: 'Support' }, page: { id: 'page-1', title: 'Ticket' }, role, viewer: { userId: 'u', teamIds: [], roleIds: [] }, rule }
    },
    facts: async (c: ServiceContext) => facts(new Set(c.permissions ?? [])),
    startWorkflow,
    rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
    cache: async () => ({ get: async (k: string) => cache.get(k) ?? null, set: async (k: string, v: string) => { cache.set(k, v) } }),
  })
})
const send = (c: ServiceContext, values: Record<string, unknown>, rule = 'rep-conversation-1-0', key = 'rp-key-0001') => runAppRuleAction(c, 'app-1', { page: 'ticket', rule_id: rule, path: 'then.1', values, idempotency_key: key })
const CAN = ['workflows.view', 'workflows.activate']

describe('authz and server-side input mapping', () => {
  it('a viewer can’t send; a contributor can', async () => {
    role = 'viewer'
    await expect(send(ctx(CAN), { 'inputs.reply_text': 'Hello' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(startWorkflow).not.toHaveBeenCalled()
    role = 'contributor'
    await expect(send(ctx(['workflows.view']), { 'inputs.reply_text': 'Hello' }, undefined, 'rp-key-0002')).rejects.toMatchObject({ code: 'forbidden' })
    const r = await send(ctx(CAN), { 'inputs.reply_text': 'Hello', 'inputs.ticket_id': 'T1', 'inputs.actor_email': 'a@b.c' }, undefined, 'rp-key-0003')
    expect(r.result).toMatchObject({ started: true, status: 'completed' })
  })

  it('the browser can’t change the workflow, the fixed inputs or add inputs', async () => {
    await send(ctx(CAN), { 'inputs.reply_text': 'Hello', 'inputs.action': 'close', 'inputs.write_back': 'false', workflow_id: WF2, 'inputs.ticket_id': 'T1' })
    expect(startWorkflow).toHaveBeenCalledTimes(1)
    const input = startWorkflow.mock.calls[0][1] as any
    expect(input.workflow_id).toBe(WF)
    expect(input.variables).toMatchObject({ action: 'reply', reply_text: 'Hello', ticket_id: 'T1', app_id: 'app-1', app_rule_id: 'rep-conversation-1-0' })
    expect(input.variables).not.toHaveProperty('write_back')
    // An extra action runs its OWN saved inputs.
    await send(ctx(CAN), { 'inputs.reply_text': 'Bye', 'inputs.action': 'reply' }, 'rep-conversation-1-2', 'rp-key-0004')
    expect((startWorkflow.mock.calls[1][1] as any).variables.action).toBe('close')
    // A rule that isn't on the saved page doesn't exist.
    await expect(send(ctx(CAN), {}, 'rep-conversation-1-7', 'rp-key-0005')).rejects.toThrow(/rule/)
  })

  it('the reply is an untrusted prompt value: over max_length refused; a repeated key replays instead of starting twice', async () => {
    await expect(send(ctx(CAN), { 'inputs.reply_text': 'x'.repeat(51) })).rejects.toMatchObject({ code: 'validation_error' })
    await send(ctx(CAN), { 'inputs.reply_text': 'once' }, undefined, 'rp-key-same')
    const again = await send(ctx(CAN), { 'inputs.reply_text': 'once' }, undefined, 'rp-key-same')
    expect(again.replayed).toBe(true)
    expect(startWorkflow).toHaveBeenCalledTimes(1)
  })

  it('reply HTML is sanitised on the server', async () => {
    const layout = layoutOf(replyConfig({ input: 'rich_text', action: { kind: 'start_workflow', workflow_id: WF, inputs: { body: '{{reply.html}}' } }, extra_actions: [] }))
    Object.assign(appActionDeps, { loadRule: async () => ({ db: {}, app: { id: 'app-1', name: 'S' }, page: { id: 'p', title: 'P' }, role: 'contributor', viewer: {}, rule: derivedButtonRules(layout)[0] }) })
    await send(ctx(CAN), { 'inputs.body': '<p>Hi<script>alert(1)</script></p>' })
    expect((startWorkflow.mock.calls[0][1] as any).variables.body).not.toContain('<script')
  })
})

/* ── The engine run and its outcome (optimistic: sent / draft kept) ──── */

function env(server: (rule: AppRule, path: string, slots: Record<string, string>, key?: string) => Promise<unknown>) {
  const client = vi.fn(async () => null)
  return { client, env: { scope: () => ({ param: {}, var: { t_status: 'open' }, sys: { now: new Date().toISOString(), user: { email: 'me@x.io' } }, filter: { ticket: 'T1' } }) as any, setVariable: () => ({ changed: false, error: 'Unknown variable' }), runClient: client, runServer: server } }
}

describe('engine: the box’s answers, the outcome', () => {
  const r = parse(replyConfig({ on_result: { failed_when: { conditions: [{ column: 'result.result_ok', operator: 'neq', value: 'true' }] } } })).reply
  const rules = derivedButtonRules({ widgets: [{ id: 'conversation-1', type: 'conversation', config: { reply: r } }] })
  const event = (index = 0) => ({ type: 'reply_sent' as const, widget: 'conversation-1', button: index, key: 'rp-k1', answers: replyAnswers(r, { text: 'Hello there', html: '<p>Hello there</p>' }), payload: {} })

  it('answers stand in for the prompt dialog; slots and the idempotency key reach the server', async () => {
    const server = vi.fn(async () => ({ started: true, status: 'completed', result_ok: true }))
    const e = env(server)
    const outcomes: RuleOutcome[] = []
    await runRules(rules, event(), e.env as any, 0, outcomes)
    expect(e.client).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt' }), expect.anything(), expect.anything())
    expect(server).toHaveBeenCalledWith(expect.objectContaining({ id: 'rep-conversation-1-0' }), 'then.1', expect.objectContaining({ 'inputs.reply_text': 'Hello there', 'inputs.ticket_id': 'T1', 'inputs.actor_email': 'me@x.io', 'inputs.action': 'reply' }), 'rp-k1')
    expect(replySent(r, replyVariants(r)[0], outcomes, 'conversation-1')).toEqual({ sent: true, error: null })
  })

  it('not sent → the draft is kept: refused, the run failed, or failed_when holds', async () => {
    const cases: Array<[() => Promise<unknown>, string]> = [
      [async () => { throw new Error('Your app role is read-only') }, 'read-only'],
      [async () => ({ started: true, status: 'failed', error: 'Firestore said no' }), 'Firestore said no'],
      [async () => ({ started: true, status: 'completed' }), 'workflow run failed'],
    ]
    for (const [server, why] of cases) {
      const e = env(server)
      const outcomes: RuleOutcome[] = []
      await runRules(rules, event(), e.env as any, 0, outcomes)
      const s = replySent(r, replyVariants(r)[0], outcomes, 'conversation-1')
      expect(s.sent).toBe(false)
      expect(s.error).toContain(why)
    }
    // No rule for that variant (not offered to this viewer): not sent.
    expect(replySent(r, replyVariants(r)[1], [], 'conversation-1').sent).toBe(false)
  })

  it('long replies are not cut to 2,000 characters in the browser (the server applies max_length)', () => {
    const long = 'y'.repeat(5000)
    const slots = resolveSlots({ type: 'start_workflow', workflow_id: WF, inputs: { t: '{{prompt.reply_text}}', u: 'pre {{prompt.reply_text}}' } } as any, { param: {}, var: {}, sys: {}, filter: {}, prompt: { reply_text: long } } as any)
    expect(slots['inputs.t']).toHaveLength(5000)
    expect(slots['inputs.u'].length).toBe(2000)
  })
})

/* ── Presentation, show_if, the composer ─────────────────────────────── */

describe('presentation and UI', () => {
  const all = facts(new Set(CAN))
  it('viewers get no reply box; contributors do; an extra action they can’t use is turned off in place', () => {
    const viewer = presentLayout(saved as any, all, 'viewer')
    expect((viewer.widgets[0].config as any).reply).toBeNull()
    const contributor = presentLayout(saved as any, all, 'contributor')
    expect((contributor.widgets[0].config as any).reply.action.workflow_id).toBe(WF)
    const mixed = layoutOf(replyConfig({ extra_actions: [{ label: 'Elsewhere', action: { kind: 'start_workflow', workflow_id: '44444444-4444-4444-8444-444444444444', inputs: {} } }, ...replyConfig().extra_actions as any[]] }))
    const shown = (presentLayout(mixed as any, all, 'contributor').widgets[0].config as any).reply
    expect(shown.extra_actions.map((x: any) => x.enabled !== false)).toEqual([false, true, true])
    // Indexes stay: the rule ids the browser derives match the server's.
    expect(derivedButtonRules({ widgets: [{ id: 'conversation-1', type: 'conversation', config: { reply: shown } }] }).map((x) => x.id)).toContain(replyRuleId('conversation-1', 2))
    // Without the right to start the workflow: no box, but the thread stays.
    const noStart = presentLayout(saved as any, facts(new Set(['workflows.view'])), 'contributor')
    expect(noStart.widgets).toHaveLength(1)
    expect((noStart.widgets[0].config as any).reply).toBeNull()
    expect(widgetBindings(saved.widgets[0] as any).objects.filter((o) => o.kind === 'workflow').every((o) => o.action && o.optional)).toBe(true)
  })

  it('show_if hides the box when the ticket is closed', () => {
    const r = parse(replyConfig()).reply
    expect(conditionsMet(r.show_if, { param: {}, var: { t_status: 'open' }, sys: { now: '' }, filter: {} } as any)).toBe(true)
    expect(conditionsMet(r.show_if, { param: {}, var: { t_status: 'closed' }, sys: { now: '' }, filter: {} } as any)).toBe(false)
    expect(readFileSync('components/apps/widgets/conversation-reply-box.tsx', 'utf8')).toMatch(/has\(reply\.show_if\) && !conditionsMet\(reply\.show_if/)
  })

  it('Enter sends, Shift+Enter is a new line, never while composing; Ctrl / ⌘+Enter always', () => {
    const k = (over: Record<string, unknown>) => ({ key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...over }) as any
    expect(sendsOnKey(k({}), true)).toBe(true)
    expect(sendsOnKey(k({ shiftKey: true }), true)).toBe(false)
    expect(sendsOnKey(k({ isComposing: true }), true)).toBe(false)
    expect(sendsOnKey(k({}), false)).toBe(false)
    expect(sendsOnKey(k({ metaKey: true }), false)).toBe(true)
    expect(sendsOnKey(k({ key: 'a' }), true)).toBe(false)
  })

  it('the composer: split Send with the extra actions, read-only while sending, the kept draft and its reason', () => {
    const base = { id: 'reply-c', value: { text: 'Draft kept', html: '' }, onChange: () => undefined, onSend: () => undefined, sends: [{ key: 0, label: 'Send' }, { key: 1, label: 'Reply and resolve' }] }
    const idle = renderToStaticMarkup(h(MessageComposer, base))
    expect(idle).toContain('data-composer-more')
    expect(idle).toContain('Draft kept')
    expect(idle).toMatch(/aria-keyshortcuts="Enter"/)
    const busy = renderToStaticMarkup(h(MessageComposer, { ...base, busy: true }))
    expect(busy).toMatch(/aria-busy="true"/)
    expect(busy).toMatch(/readOnly|readonly/)
    expect(busy).toMatch(/<button[^>]*disabled[^>]*data-composer-send="0"|data-composer-send="0"[^>]*disabled/)
    const failed = renderToStaticMarkup(h(MessageComposer, { ...base, error: 'Not sent: the workflow run failed. Your reply is kept.' }))
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('Draft kept')
    const over = renderToStaticMarkup(h(MessageComposer, { ...base, maxLength: 5 }))
    expect(over).toContain('data-composer-counter')
    expect(over).toContain('aria-invalid="true"')
    const closed = renderToStaticMarkup(h(MessageComposer, { ...base, disabledReason: 'This ticket is closed' }))
    expect(closed).toContain('This ticket is closed')
  })

  it('optimistic: the reply box shows the message as pending, clears, and restores the draft when not sent; reads fresh after', () => {
    const src = readFileSync('components/apps/widgets/conversation-reply-box.tsx', 'utf8')
    expect(src).toMatch(/onPending\(\{ id: key/)
    expect(src).toMatch(/setValue\(draft\.value\)/)
    expect(src).toMatch(/askFresh\(context\.app, \[widget\.id\]\)/)
    expect(readFileSync('components/apps/widgets/reference-widgets.tsx', 'utf8')).toContain('data-message-pending')
  })
})
