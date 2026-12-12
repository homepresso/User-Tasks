/* eslint-disable @typescript-eslint/no-explicit-any -- widget configs */
import type { AppRule } from './rules'
import { derivedReplyRules } from './conversation-reply'
import { explicitResultCondition, hasOptimistic, mapOptimisticTemplates, RESULT_FLAG_VARIABLES, runsInBackground } from './optimistic'

/**
 * Rules that buttons imply (pure, client-safe; __tests__/apps-reference-widgets.test.ts).
 *
 * A Buttons widget's "Start a workflow" with `inputs` (and optionally a
 * `prompt`) starts the workflow at once on the server instead of opening its
 * start form: the page runs a rule DERIVED from the saved button — prompt →
 * start_workflow (inputs as templates: {{filter.ticket}}, {{var.x}},
 * {{prompt.reply_text}}) → a success message → refresh the page's widgets.
 *
 * The browser and the server (lib/services/apps.ts loadRuleForAction) derive
 * the same rule from the same saved page, so the server only ever runs what
 * the page's editors saved (fixed values from the saved button, template
 * values from the browser — as for any rule).
 */

export const BUTTON_RULE_PREFIX = 'btn-'

/** Does this button start a workflow directly (inputs, a prompt or result reactions)? */
export function startsDirectly(action: any): boolean {
  return action?.kind === 'start_workflow' && (!!action.prompt || !!action.on_result?.length || !!action.result_variables?.length || hasOptimistic(action.optimistic) || action.run === 'background' || (!!action.inputs && Object.keys(action.inputs).length > 0))
}

/** Does this button / row action run as a derived page rule (a direct workflow start, or a workflow task action)? */
export function derivesRule(action: any): boolean {
  return startsDirectly(action) || action?.kind === 'task_action'
}

/** A button / row action's rule actions: a direct workflow start, or a workflow task action. */
export function actionRuleActions(a: any, label: string | undefined, offset: number): any[] {
  return a?.kind === 'task_action' ? taskActionRuleActions(a, label, offset) : workflowActions(a, label, offset)
}

const ruleIdFor = (widgetId: string, index: number) => `${BUTTON_RULE_PREFIX}${widgetId}-${index}`.slice(0, 40)

/**
 * The button index a data widget's empty-state button (config.empty.action)
 * reports in its button_click event — data widgets have no buttons of their
 * own, so page rules can also react to it (When button clicked, button 24).
 */
export const EMPTY_ACTION_BUTTON = 23

/** The rules a page's buttons imply (in widget order) — and conversation reply boxes (lib/apps/conversation-reply.ts). */
export function derivedButtonRules(layout: { widgets?: ReadonlyArray<{ id: string; type: string; config?: unknown }> } | null | undefined): AppRule[] {
  const out: AppRule[] = []
  for (const w of layout?.widgets ?? []) {
    const empty = (w.config as any)?.empty?.action
    if (empty && w.type !== 'actions' && derivesRule(empty.action)) {
      out.push({ id: `${BUTTON_RULE_PREFIX}${w.id}-empty`.slice(0, 40), name: `${empty.label || 'Button'} (empty state)`, enabled: true, when: { type: 'button_click', widget: w.id, button: EMPTY_ACTION_BUTTON }, then: actionRuleActions(empty.action, empty.label, 0), on_error_actions: [{ type: 'message', text: 'That didn’t work: {{event.error.message}}', tone: 'danger' }] } as unknown as AppRule)
    }
    // A conversation's reply box: Send and its extra actions (lib/apps/conversation-reply.ts).
    if (w.type === 'conversation') { out.push(...derivedReplyRules(w)); continue }
    if (w.type === 'data_grid' || w.type === 'card_view') {
      // Grid / card row actions with an action of their own (else the page's row action rules do the work).
      const actions = ((w.config as any)?.row_actions ?? []) as any[]
      actions.forEach((r, i) => {
        const a = r?.action
        if (!a) return
        const then: any[] = []
        if (r.confirm) then.push({ type: 'confirm', title: rowText(r.confirm.title), message: rowText(r.confirm.message ?? ''), then: [], else: [] })
        if (a.kind === 'open_page') then.push({ type: 'navigate', page_slug: a.page_slug, params: {}, filters: rowTemplates(a.filters ?? {}), ...(a.app ? { app: a.app } : {}) })
        else if (a.kind === 'task_action') then.push(...taskActionRuleActions(rowTaskAction(a), r.label, then.length))
        else if (a.kind === 'start_workflow' && a.workflow_id) then.push(...workflowActions({ ...a, inputs: rowTemplates(a.inputs ?? {}), on_result: rowOnResult(a.on_result), ...(a.optimistic ? { optimistic: mapOptimisticTemplates(a.optimistic, rowText) } : {}), ...(a.pending_message ? { pending_message: rowText(a.pending_message) } : {}) }, r.label, then.length))
        else return
        // A declined confirmation: the rest only runs when it was confirmed (results.0 is true).
        const ok = { column: 'results.0', operator: 'eq', value: 'true' }
        const rule = r.confirm ? [then[0], ...then.slice(1).map((x: any) => ({ ...x, when: x.when ? { match: 'all', conditions: [ok, { match: x.when.match ?? 'all', conditions: x.when.conditions }] } : { match: 'all', conditions: [ok] } }))] : then
        out.push({ id: `${ROW_RULE_PREFIX}${w.id}-${i}`.slice(0, 40), name: `${r.label || 'Row action'} (row action)`, enabled: true, when: { type: 'row_action', widget: w.id, button: i }, then: rule, on_error_actions: [{ type: 'message', text: 'That didn’t work: {{event.error.message}}', tone: 'danger' }] } as unknown as AppRule)
      })
      continue
    }
    // Buttons and tiles alike (both raise "Button clicked" with their position).
    const buttons = buttonListOf(w)
    if (!buttons) continue
    const noun = w.type === 'tiles' ? 'tile' : 'button'
    buttons.forEach((b, i) => {
      const a = b?.action
      if (!derivesRule(a)) return
      const then = actionRuleActions(a, b.label, 0)
      out.push({ id: ruleIdFor(w.id, i), name: `${b.label || (noun === 'tile' ? 'Tile' : 'Button')} (${noun})`, enabled: true, when: { type: 'button_click', widget: w.id, button: i }, then, on_error_actions: [{ type: 'message', text: 'That didn’t work: {{event.error.message}}', tone: 'danger' }] } as unknown as AppRule)
    })
  }
  return out
}

/** The buttons of a Buttons widget or the tiles of a Tiles widget (each raises "Button clicked" with its position); null for other widgets. */
export function buttonListOf(w: { type: string; config?: unknown } | null | undefined): any[] | null {
  if (w?.type === 'actions') return ((w.config as any)?.buttons ?? []) as any[]
  if (w?.type === 'tiles') return ((w.config as any)?.tiles ?? []) as any[]
  return null
}

export const ROW_RULE_PREFIX = 'row-'

/** {{row.x}} (the clicked / selected row) → {{event.row.x}} in a row action's templates. */
const rowText = (t: string) => t.replace(/\{\{\s*row\.([A-Za-z0-9_.-]+)\s*\}\}/g, '{{event.row.$1}}').replace(/\{\{\s*selected\.(ids|rows|count)\s*\}\}/g, '{{event.selected.$1}}').replace(/\{\{=([^}]*)\}\}/g, (m, body: string) => `{{=${body.replace(/\bselected\.(ids|rows|count)\b/g, 'event.selected.$1')}}}`)
function rowTemplates(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, rowText(String(v))]))
}
function rowOnResult(list: any[] | undefined): any[] | undefined {
  return list?.map((r) => ({ ...r, ...(r.rerun_inputs ? { rerun_inputs: rowTemplates(r.rerun_inputs) } : {}), ...(r.open_page ? { open_page: { ...r.open_page, filters: rowTemplates(r.open_page.filters ?? {}) } } : {}) }))
}

/** A row action's task action with {{row.x}} → {{event.row.x}} in every template. */
function rowTaskAction(a: any): any {
  const target = a.target?.by === 'record' ? { ...a.target, value: rowText(String(a.target.value ?? '')) } : a.target?.by === 'task_id' ? { ...a.target, task_id: rowText(String(a.target.task_id ?? '')) } : a.target
  const text = (v: unknown) => (typeof v === 'string' ? rowText(v) : v)
  return { ...a, target, outcome: text(a.outcome), comment: text(a.comment), assign_to: text(a.assign_to), on_behalf_note: text(a.on_behalf_note), ...(a.values ? { values: rowTemplates(a.values) } : {}) }
}

/**
 * A "workflow task" button / row action as rule actions: prompt → the task
 * action (as the viewer, on the server) → a success message (unless no task
 * matched) → refresh. The not-found message, when configured, comes from the
 * action itself (lib/apps/rules.ts).
 */
export function taskActionRuleActions(a: any, label: string | undefined, offset: number): any[] {
  const then: any[] = []
  if (a.prompt) then.push({ type: 'prompt', ...a.prompt })
  const at = offset + then.length
  const { kind: _kind, prompt: _prompt, success_message, refresh, ...config } = a
  then.push({ type: 'task_action', ...config, on_error: 'run' })
  const done = a.operation === 'claim' ? 'claimed' : a.operation === 'reassign' ? 'reassigned' : 'done'
  then.push({ type: 'message', text: success_message || `${label || 'Task'}: ${done}.`, tone: 'success', when: { match: 'all', conditions: [{ column: `results.${at}.found`, operator: 'eq', value: 'true' }] } })
  if (refresh !== false) then.push({ type: 'refresh', widgets: [] })
  return then
}

const NEGATE: Record<string, string> = { eq: 'neq', neq: 'eq', gt: 'lte', lte: 'gt', lt: 'gte', gte: 'lt', is_set: 'is_not_set', is_not_set: 'is_set' }

/**
 * A "start a workflow" button / row action as rule actions: prompt → start
 * (waiting for the run when it reacts to the result) → a success message
 * (when no reaction applies) → each on_result reaction (when its
 * conditions hold over {{result.status}} / the result variables: confirm
 * and start again with rerun_inputs, a message, or open a page) → refresh.
 * `offset`: actions already before these in the rule (their results index).
 */
export function workflowActions(a: any, label: string | undefined, offset: number): any[] {
  const then: any[] = []
  if (a.prompt) then.push({ type: 'prompt', ...a.prompt })
  const reactions: any[] = a.on_result ?? []
  const at = offset + then.length // the start action's index in the rule's results
  const col = (c: string) => `results.${at}.${c.replace(/^result\./, '')}`
  const named = new Set<string>(a.result_variables ?? [])
  for (const r of reactions) for (const c of r.when?.conditions ?? []) { const n = String(c.column).replace(/^result\./, '').split('.')[0]; if (n && n !== 'status' && n !== 'run_id' && n !== 'error') named.add(n) }
  // Background (lib/apps/optimistic.ts): the run starts and the button is free at once; the rest runs when it ends.
  const background = runsInBackground(a)
  if (background) for (const n of RESULT_FLAG_VARIABLES) named.add(n)
  const waits = background || reactions.length > 0 || named.size > 0
  const instant = { ...(hasOptimistic(a.optimistic) ? { optimistic: a.optimistic } : {}), ...(a.pending_message ? { pending_message: a.pending_message } : {}) }
  const start = (inputs: Record<string, string>, first = true) => ({ type: 'start_workflow', workflow_id: a.workflow_id, inputs, on_error: 'run', ...(background && first ? { run: 'background', result_variables: [...named].slice(0, 10) } : waits ? { wait: true, result_variables: [...named].slice(0, 10) } : {}), ...(first ? instant : {}) })
  const done = { type: 'message', text: a.success_message || `${label || 'Started'}: done.`, tone: 'success' }
  then.push(start(a.inputs ?? {}))
  const when = (r: any) => ({ match: r.when?.match ?? 'all', conditions: (r.when?.conditions ?? []).map((c: any) => explicitResultCondition({ ...c, column: col(String(c.column)) })) })
  // The success message when no reaction applies (and the run didn't fail) — negations of single-condition reactions; otherwise always.
  const negatable = reactions.every((r) => (r.when?.conditions ?? []).length === 1 && NEGATE[r.when.conditions[0].operator])
  const failed = waits ? [{ column: col('status'), operator: 'neq', value: 'failed' }] : []
  const noneApply = negatable ? reactions.map((r) => { const c = r.when.conditions[0]; return explicitResultCondition({ ...c, column: col(String(c.column)), operator: NEGATE[c.operator] }) }) : []
  // Background runs: never the success message when the workflow said no (result_ok false).
  const refused = background ? [explicitResultCondition({ column: col('result_ok'), operator: 'neq', value: 'false' })] : []
  then.push(failed.length || noneApply.length || refused.length ? { ...done, when: { match: 'all', conditions: [...failed, ...refused, ...noneApply] } } : done)
  // A refusal (result_ok false) with no reaction of its own: its message (background runs always read result_ok).
  if (background && !reactions.some((r) => (r.when?.conditions ?? []).some((c: any) => /result_ok/.test(String(c.column))))) then.push({ type: 'message', text: `{{results.${at}.result_message}}`, tone: 'danger', when: { match: 'all', conditions: [explicitResultCondition({ column: col('result_ok'), operator: 'eq', value: 'false' })] } })
  if (waits) then.push({ type: 'message', text: `${label || 'The workflow'} failed: {{results.${at}.error}}`, tone: 'danger', when: { match: 'all', conditions: [{ column: col('status'), operator: 'eq', value: 'failed' }] } })
  for (const r of reactions) {
    const follow: any[] = []
    if (r.rerun_inputs) follow.push(start({ ...(a.inputs ?? {}), ...r.rerun_inputs }, false), done)
    if (r.message) follow.push({ type: 'message', text: r.message, tone: r.tone ?? 'info' })
    if (r.open_page) follow.push({ type: 'navigate', page_slug: r.open_page.page_slug, params: {}, filters: r.open_page.filters ?? {}, ...(r.open_page.app ? { app: r.open_page.app } : {}) })
    // A one-time secret of the run (lib/services/workflow-run-secrets.ts): the run id is the start action's.
    if (r.reveal?.variable) follow.push({ type: 'reveal_secret', run_id: `{{results.${at}.run_id}}`, variable: r.reveal.variable, title: r.reveal.title || 'Copy it now', message: r.reveal.message ?? '', ...(r.reveal.snippet ? { snippet: r.reveal.snippet } : {}), ...(r.reveal.copy_label ? { copy_label: r.reveal.copy_label } : {}) })
    if (r.confirm) then.push({ type: 'confirm', when: when(r), title: r.confirm.title, message: r.confirm.message ?? '', ...(r.confirm.confirm_label ? { confirm_label: r.confirm.confirm_label } : {}), then: follow, else: [] })
    else then.push(...follow.map((f) => ({ ...f, when: when(r) })))
  }
  if (a.refresh !== false) then.push({ type: 'refresh', widgets: [] })
  return then
}
