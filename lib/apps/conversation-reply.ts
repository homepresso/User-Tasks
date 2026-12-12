/* eslint-disable @typescript-eslint/no-explicit-any -- widget configs and rule actions */
import { conditionsMet, type AppRule, type RuleOutcome } from './rules'
import type { ConversationReply, ReplyAction } from './schema'
import { explicitResultCondition, hasOptimistic, mapOptimisticTemplates } from './optimistic'

/**
 * A conversation widget's reply box (pure, client-safe;
 * __tests__/apps-conversation-reply.test.ts).
 *
 * Governed exactly like a Buttons widget's start_workflow button
 * (lib/apps/button-rules.ts): Send and each extra action is a page rule
 * DERIVED from the saved widget —
 *
 *   When reply sent (widget, index)
 *     → prompt (the reply's values, filled from the box: event.answers)
 *     → start_workflow / table_create with the saved inputs, the reply
 *       tokens rewritten to prompt tokens ({{reply.text}} → {{prompt.reply_text}})
 *     → a success message / a failure message (run failed or on_result.failed_when)
 *     → refresh the page (on_result.refresh "page")
 *
 * The browser and the server (lib/services/apps.ts loadRuleForAction via
 * derivedButtonRules) derive the same rule from the same saved page, so the
 * server only runs what the page's editors saved: the workflow / table and
 * the input names come from the saved config, fixed values are used as
 * saved, and the reply's values are prompt values — untrusted, capped at
 * max_length and (HTML) sanitised on the server (checkPromptLimits).
 * Viewers never run it (ruleActionAllowed: workflow starts and writes are
 * for contributors and editors), and the page sent to a viewer has no reply
 * box (lib/apps/governance.ts presentLayout).
 */

export const REPLY_RULE_PREFIX = 'rep-'
export const REPLY_TEXT_FIELD = 'reply_text'
export const REPLY_HTML_FIELD = 'reply_html'
/** The most characters a reply keeps when the designer set no max_length (the prompt values' ceiling). */
export const REPLY_MAX_DEFAULT = 20_000
/** Where the start / write action sits in a derived reply rule (after the prompt). */
export const REPLY_ACTION_INDEX = 1
const PLACEHOLDER_ID = /^0{8}-/

export const replyRuleId = (widgetId: string, index: number) => `${REPLY_RULE_PREFIX}${widgetId}-${index}`.slice(0, 40)

/** One way to send: Send (index 0) and each extra action (1–3), with its own action. */
export interface ReplyVariant {
  index: number
  label: string
  icon: string | null
  action: ReplyAction
  success_message: string | null
  show_if: unknown
  enabled: boolean
}

/** Send and its extra actions, in place (an extra action's index never changes when another is turned off). */
export function replyVariants(r: ConversationReply): ReplyVariant[] {
  return [
    { index: 0, label: r.send_label || 'Send', icon: null, action: r.action, success_message: r.success_message ?? null, show_if: null, enabled: true },
    ...(r.extra_actions ?? []).slice(0, 3).map((x, i) => ({ index: i + 1, label: x.label, icon: x.icon ?? null, action: x.action, success_message: x.success_message ?? null, show_if: x.show_if ?? null, enabled: x.enabled !== false })),
  ]
}

/** {{reply.text}} / {{reply.html}} / {{reply.files}} (also inside {{= … }}) → the derived prompt's tokens. */
export function replyTemplate(t: string, filesField: string | null): string {
  const name = (k: string) => (k === 'text' ? REPLY_TEXT_FIELD : k === 'html' ? REPLY_HTML_FIELD : filesField ?? '')
  return t
    .replace(/\{\{\s*reply\.(text|html|files)\s*\}\}/g, (m, k: string) => (name(k) ? `{{prompt.${name(k)}}}` : ''))
    .replace(/\{\{=([^}]*)\}\}/g, (m, body: string) => `{{=${body.replace(/\breply\.(text|html|files)\b/g, (x, k: string) => (name(k) ? `prompt.${name(k)}` : '""'))}}}`)
}

/** The values the box collected → the derived prompt's answers (event.answers). */
export function replyAnswers(r: ConversationReply, v: { text: string; html: string; files?: string }): Record<string, string> {
  return { [REPLY_TEXT_FIELD]: v.text, [REPLY_HTML_FIELD]: v.html, ...(r.attachments?.input ? { [r.attachments.input]: v.files ?? '' } : {}) }
}

/** The prompt standing for the box: its fields carry the limits the server checks (length, rich text sanitising, file rules). */
function replyPrompt(r: ConversationReply): any {
  const max = r.max_length ?? REPLY_MAX_DEFAULT
  return {
    type: 'prompt', title: 'Reply',
    fields: [
      { name: REPLY_TEXT_FIELD, label: 'Reply', kind: 'textarea', max_length: max },
      { name: REPLY_HTML_FIELD, label: 'Reply (HTML)', kind: 'rich_text', output: 'html', max_length: max },
      ...(r.attachments?.input ? [{ name: r.attachments.input, label: 'Attachments', kind: 'file', files: fileRules(r.attachments) }] : []),
    ],
  }
}

function fileRules(a: NonNullable<ConversationReply['attachments']>) {
  const { input: _input, ...rules } = a
  void _input
  return rules
}

const NEGATE: Record<string, string> = { eq: 'neq', neq: 'eq', gt: 'lte', lte: 'gt', lt: 'gte', gte: 'lt', is_set: 'is_not_set', is_not_set: 'is_set' }
const resultColumn = (c: string) => `results.${REPLY_ACTION_INDEX}.${String(c).replace(/^result\./, '')}`
/** {{result.x}} in a reply's messages → the start action's result ({{results.1.x}}). */
const resultText = (t: string) => t.replace(/\{\{\s*result\.([A-Za-z0-9_.-]+)\s*\}\}/g, `{{results.${REPLY_ACTION_INDEX}.$1}}`)

/** "Not sent" over the start action's result: the run failed, or on_result.failed_when holds. Null: never (a row write fails by throwing). */
export function replyFailedGroup(r: ConversationReply, action: ReplyAction): any | null {
  if (action.kind !== 'start_workflow') return null
  const fw = r.on_result?.failed_when
  const failed = { column: resultColumn('status'), operator: 'eq', value: 'failed' }
  return { match: 'any', conditions: [failed, ...(fw ? [{ match: fw.match ?? 'any', conditions: fw.conditions.map((c) => explicitResultCondition({ ...c, column: resultColumn(c.column) })) }] : [])] }
}

/** Its opposite (each failed_when operator has one): the run didn't fail and failed_when doesn't hold. */
function replyOkGroup(r: ConversationReply, action: ReplyAction): any | null {
  if (action.kind !== 'start_workflow') return null
  const fw = r.on_result?.failed_when
  const ok = { column: resultColumn('status'), operator: 'neq', value: 'failed' }
  return { match: 'all', conditions: [ok, ...(fw ? [{ match: (fw.match ?? 'any') === 'any' ? 'all' : 'any', conditions: fw.conditions.map((c) => explicitResultCondition({ ...c, column: resultColumn(c.column), operator: NEGATE[c.operator] })) }] : [])] }
}

/** The run variables the start action reads back: on_result.result_variables and those failed_when names. */
function resultVariables(r: ConversationReply): string[] {
  const names = new Set(r.on_result?.result_variables ?? [])
  for (const c of r.on_result?.failed_when?.conditions ?? []) { const n = String(c.column).replace(/^result\./, '').split('.')[0]; if (n && !['status', 'run_id', 'error', 'started'].includes(n)) names.add(n) }
  return [...names].slice(0, 10)
}

/**
 * Does Send run in the background (lib/apps/optimistic.ts)? While the
 * message shows at once (optimistic, the default) and run isn't "wait": the
 * box frees at once; the message stays "Sending…" until the run ends.
 */
export function replyInBackground(r: Pick<ConversationReply, 'optimistic' | 'run'>): boolean {
  return r.run === 'background' || (r.run !== 'wait' && r.optimistic !== false)
}

/** One variant's rule actions (prompt → start / write → messages → refresh). */
export function replyRuleActions(r: ConversationReply, v: ReplyVariant): any[] {
  const files = r.attachments?.input ?? null
  const map = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, t]) => [k, replyTemplate(String(t), files)]))
  const then: any[] = [replyPrompt(r)]
  const a = v.action
  const optimistic = hasOptimistic(a.optimistic) ? { optimistic: mapOptimisticTemplates(a.optimistic, (t) => replyTemplate(t, files)) } : {}
  if (a.kind === 'start_workflow') then.push({ type: 'start_workflow', workflow_id: a.workflow_id, inputs: map(a.inputs ?? {}), on_error: 'run', ...(replyInBackground(r) ? { run: 'background' } : { wait: true }), result_variables: resultVariables(r), ...optimistic, pending_message: '' })
  else then.push({ type: 'table_create', table_id: a.table_id, values: map(a.values ?? {}), on_error: 'run', ...optimistic, pending_message: '' })
  const ok = replyOkGroup(r, a)
  const failed = replyFailedGroup(r, a)
  if (v.success_message) then.push({ type: 'message', text: resultText(v.success_message), tone: 'success', ...(ok ? { when: ok } : {}) })
  if (failed) then.push({ type: 'message', text: r.on_result?.failure_message ? resultText(r.on_result.failure_message) : `Not sent: the workflow run failed. {{results.${REPLY_ACTION_INDEX}.error}}`, tone: 'danger', when: failed })
  if (r.on_result?.refresh === 'page') then.push({ type: 'refresh', widgets: [], ...(ok ? { when: ok } : {}) })
  return then
}

/** The rules a conversation widget's reply box implies (Send, then each extra action; none while off or before a workflow / table is picked). */
export function derivedReplyRules(widget: { id: string; type: string; config?: unknown }): AppRule[] {
  if (widget.type !== 'conversation') return []
  const r = (widget.config as { reply?: ConversationReply | null } | undefined)?.reply
  if (!r || r.enabled === false || !r.action) return []
  const out: AppRule[] = []
  for (const v of replyVariants(r)) {
    const id = v.action.kind === 'start_workflow' ? v.action.workflow_id : v.action.table_id
    if (!id || PLACEHOLDER_ID.test(id)) continue
    out.push({
      id: replyRuleId(widget.id, v.index), name: `${v.label} (reply box)`, enabled: true,
      when: { type: 'reply_sent', widget: widget.id, button: v.index },
      then: replyRuleActions(r, v),
      // Refused or not run at all (no access, too long, the endpoint failed): the reason.
      on_error_actions: [{ type: 'message', text: 'Not sent: {{event.error.message}}', tone: 'danger' }],
    } as unknown as AppRule)
  }
  return out
}

/**
 * Did the reply go? From the derived rule's outcome: no rule ran (not
 * offered), an action failed or was refused, or the run failed /
 * failed_when held — then it wasn't sent and the box keeps the draft.
 */
export function replySent(r: ConversationReply, v: ReplyVariant, outcomes: readonly RuleOutcome[], widgetId: string): { sent: boolean; error: string | null } {
  const o = outcomes.find((x) => x.rule === replyRuleId(widgetId, v.index))
  if (!o) return { sent: false, error: 'This reply action isn’t available here' }
  if (o.outcome !== 'ok') return { sent: false, error: o.error ?? 'Not sent' }
  const failed = replyFailedGroup(r, v.action)
  if (failed && conditionsMet(failed, { param: {}, var: {}, sys: { now: new Date().toISOString() }, filter: {}, results: o.results } as never)) {
    const res = o.results[REPLY_ACTION_INDEX] as { error?: unknown } | undefined
    return { sent: false, error: typeof res?.error === 'string' && res.error ? res.error : 'The workflow run failed' }
  }
  return { sent: true, error: null }
}

/** A plain reply as HTML ({{reply.html}} for a text box): escaped, paragraphs and line breaks kept. */
export function replyTextHtml(text: string): string {
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
  return text.trim() ? text.trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('') : ''
}
