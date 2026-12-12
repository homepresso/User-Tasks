import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * "Workflow task" actions in apps and forms (lib/tasks/task-action-config.ts,
 * lib/services/workflow-task-actions.ts): schema, targeting, mapping and the
 * permission model (always the task screen's service, as the viewer).
 */

const audit = vi.fn(async () => undefined)
vi.mock('@/lib/services/_shared', () => ({
  audit: (...a: unknown[]) => audit(...(a as [])),
  serviceRoleClient: async () => ({}),
  dbError: (e: unknown) => e,
}))

import {
  coerceTaskValue, describeTaskAction, mapTaskValues, newTaskActionConfig, noTaskResult, pickTargetTask, resolveTaskAction, resolvedFromSlots,
  taskActionConfigSchema, taskActionProblems, taskActionSlots, taskFitsTarget, type TaskActionConfig,
} from '@/lib/tasks/task-action-config'
import { findTargetTask, runWorkflowTaskAction, taskActionDeps } from '@/lib/services/workflow-task-actions'
import { appRuleSchema, isServerAction, serverSlots, WRITE_ACTIONS, ruleProblems, type AppRule } from '@/lib/apps/rules'
import { actionAllowed, buttonShown, isHiddenButton, presentLayout, ruleActionAllowed } from '@/lib/apps/governance'
import { canMoveToRules, legacyRuleOf, moveButtonToRules } from '@/lib/apps/button-rule-links'
import { buttonActionSchema, rowActionSchema } from '@/lib/apps/schema'
import { derivedButtonRules, derivesRule } from '@/lib/apps/button-rules'
import { buttonActions } from '@/lib/apps/events'
import { normalizeFormButtons, buttonProblems } from '@/lib/forms/buttons'
import type { ServiceContext } from '@/lib/services/context'

const WF = '22222222-2222-4222-8222-222222222222'
const ME = '77777777-7777-4777-8777-777777777777'
const OTHER = '88888888-8888-4888-8888-888888888888'
const TEAM = '99999999-9999-4999-8999-999999999999'
const TASK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TASK_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RUN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const closeTicket: TaskActionConfig = taskActionConfigSchema.parse({
  operation: 'complete',
  target: { by: 'record', workflow_id: WF, step: 'resolve', variable: 'ticket_id', value: '{{filter.ticket}}' },
  outcome: 'Close',
  comment: '{{prompt.resolution}}',
  values: { resolution: '{{prompt.resolution}}', minutes: '{{var.minutes}}' },
  if_none: 'message',
})

const ctx = (perms: string[], extra: Partial<ServiceContext> = {}): ServiceContext => ({ supabase: {} as never, tenantId: 'tenant-a', actorId: ME, permissions: new Set(perms), authKind: 'session', source: 'ui', ...extra } as ServiceContext)

/** A tiny PostgREST fake: records the filters and returns rows per table. */
function fakeDb(rows: { runs?: unknown[]; tasks?: unknown[]; task?: unknown; metadata?: unknown }) {
  const calls: Array<{ table: string; ops: Array<[string, unknown[]]> }> = []
  const db = {
    from(table: string) {
      const call = { table, ops: [] as Array<[string, unknown[]]> }
      calls.push(call)
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            const data = table === 'workflow_runs' ? rows.runs ?? [] : rows.tasks ?? []
            return (resolve: (v: unknown) => void) => resolve({ data, error: null })
          }
          if (prop === 'maybeSingle') {
            const columns = call.ops.find(([op]) => op === 'select')?.[1][0]
            return async () => ({ data: columns === 'metadata' ? { metadata: rows.metadata ?? {} } : rows.task ?? null, error: null })
          }
          return (...args: unknown[]) => { call.ops.push([prop, args]); return q }
        },
      })
      return q
    },
  }
  return { db, calls }
}

describe('task action config (schema, slots, problems)', () => {
  it('parses the shared config and refuses unknown keys', () => {
    expect(closeTicket.target).toMatchObject({ by: 'record', variable: 'ticket_id' })
    expect(taskActionConfigSchema.safeParse({ ...closeTicket, evil: true }).success).toBe(false)
    expect(taskActionConfigSchema.safeParse({ ...closeTicket, target: { ...closeTicket.target, variable: 'bad name' } }).success).toBe(false)
    expect(taskActionConfigSchema.safeParse({ ...closeTicket, values: { 'not a key': 'x' } }).success).toBe(false)
  })

  it('lists only the template slots the browser may send', () => {
    expect(taskActionSlots(closeTicket).map((s) => s.slot)).toEqual(['target.value', 'outcome', 'values.resolution', 'values.minutes', 'comment'])
    const claim = taskActionConfigSchema.parse({ operation: 'claim', target: { by: 'task_id', task_id: '{{event.row.id}}' } })
    expect(taskActionSlots(claim).map((s) => s.slot)).toEqual(['target.task_id'])
    // Slots of another operation are ignored even when sent.
    expect(resolvedFromSlots(claim, { 'target.task_id': TASK_A, outcome: 'Approve', 'values.x': '1' })).toMatchObject({ task_id: TASK_A, outcome: '', values: {} })
  })

  it('flags what still needs filling', () => {
    expect(taskActionProblems(closeTicket)).toEqual([])
    expect(taskActionProblems(newTaskActionConfig())).toEqual(expect.arrayContaining(['Choose the workflow', 'Choose the outcome']))
    expect(taskActionProblems({ ...closeTicket, operation: 'reassign' })).toContain('Say who gets the task (a user id or email)')
    expect(taskActionProblems({ ...closeTicket, on_behalf: true, comment: null })).toContain('Acting on behalf needs a note')
  })

  it('resolves form templates for the form pipeline', () => {
    const r = resolveTaskAction({ ...closeTicket, target: { ...closeTicket.target, value: '{{ticket_id}}' } as never }, (t) => (t === '{{ticket_id}}' ? 'T-42' : t === '{{prompt.resolution}}' ? 'Fixed' : 15))
    expect(r).toMatchObject({ target_value: 'T-42', outcome: 'Close', comment: 'Fixed', values: { resolution: 'Fixed', minutes: '15' } })
    expect(describeTaskAction(closeTicket, { workflow: 'New support ticket' })).toBe('Complete (Close) the open "resolve" task of "New support ticket" where ticket_id = {{filter.ticket}}')
  })
})

describe('targeting', () => {
  it('prefers the viewer’s own task, then their team’s, then the oldest', () => {
    const tasks = [
      { id: 'old', status: 'todo', assignee_id: OTHER, created_at: '2026-01-01' },
      { id: 'team', status: 'todo', assignee_id: null, assigned_team_id: TEAM, created_at: '2026-01-02' },
      { id: 'mine', status: 'in_progress', assignee_id: ME, created_at: '2026-01-03' },
      { id: 'done', status: 'completed', assignee_id: ME, created_at: '2026-01-00' },
    ]
    expect(pickTargetTask(tasks, { userId: ME, teams: [TEAM] })?.id).toBe('mine')
    expect(pickTargetTask(tasks.filter((t) => t.id !== 'mine'), { userId: ME, teams: [TEAM] })?.id).toBe('team')
    expect(pickTargetTask(tasks.filter((t) => t.id !== 'mine'), { userId: ME, teams: [] })?.id).toBe('old')
    expect(pickTargetTask([tasks[3]], { userId: ME, teams: [] })).toBeNull()
  })

  it('a task id must fit the workflow / step guard', () => {
    const target = { by: 'task_id' as const, task_id: 'x', workflow_id: WF, step: 'resolve' }
    expect(taskFitsTarget({ id: TASK_A, workflow_id: WF, workflow_step_id: 'resolve' }, target)).toBe(true)
    expect(taskFitsTarget({ id: TASK_A, workflow_id: WF, workflow_step_id: 'triage' }, target)).toBe(false)
    expect(taskFitsTarget({ id: TASK_A, workflow_id: OTHER, workflow_step_id: 'resolve' }, target)).toBe(false)
  })

  it('finds the record’s run by variable containment, then its open task at the step (tenant scoped)', async () => {
    taskActionDeps.teams = async () => []
    const { db, calls } = fakeDb({ runs: [{ id: RUN }], tasks: [{ id: TASK_A, status: 'todo', assignee_id: ME, created_at: '2026-01-01', workflow_id: WF, workflow_step_id: 'resolve', is_workflow_task: true }] })
    const task = await findTargetTask(ctx(['tasks.complete']), db as never, closeTicket, { target_value: 'T-42', task_id: '' })
    expect(task?.id).toBe(TASK_A)
    const runs = calls.find((c) => c.table === 'workflow_runs')!
    expect(runs.ops).toEqual(expect.arrayContaining([['eq', ['tenant_id', 'tenant-a']], ['eq', ['workflow_id', WF]], ['contains', ['variables', { ticket_id: 'T-42' }]]]))
    const tasks = calls.find((c) => c.table === 'tasks')!
    expect(tasks.ops).toEqual(expect.arrayContaining([['eq', ['tenant_id', 'tenant-a']], ['in', ['workflow_run_id', [RUN]]], ['eq', ['workflow_step_id', 'resolve']], ['in', ['status', ['todo', 'in_progress', 'blocked']]]]))
  })

  it('an empty record value or a bad task id finds nothing (no query on everything)', async () => {
    const { db, calls } = fakeDb({ runs: [{ id: RUN }] })
    expect(await findTargetTask(ctx(['tasks.complete']), db as never, closeTicket, { target_value: '  ', task_id: '' })).toBeNull()
    const byId = taskActionConfigSchema.parse({ operation: 'claim', target: { by: 'task_id', task_id: '{{var.t}}' } })
    expect(await findTargetTask(ctx(['tasks.complete']), db as never, byId, { target_value: '', task_id: 'not-a-uuid' })).toBeNull()
    expect(calls).toHaveLength(0)
  })
})

describe('mapping values to the task’s fields', () => {
  const fields = [
    { key: 'resolution', label: 'Resolution', type: 'textarea' },
    { key: 'minutes', label: 'Minutes', type: 'number' },
    { key: 'billable', label: 'Billable', type: 'boolean' },
    { key: 'tags', label: 'Tags', type: 'multi_choice', options: ['a', 'b'] },
    { key: 'locked', label: 'Locked', type: 'text', read_only: true },
    { key: 'files', label: 'Files', type: 'attachments' },
  ]
  it('types values and leaves empty ones out', () => {
    expect(mapTaskValues({ resolution: 'Fixed', minutes: '1,250', billable: 'yes', tags: 'a, b', blank: '' } as never, [...fields, { key: 'blank', type: 'text' }])).toEqual({ values: { resolution: 'Fixed', minutes: 1250, billable: true, tags: ['a', 'b'] }, errors: {} })
    expect(coerceTaskValue('multi_choice', '["a","b"]')).toEqual(['a', 'b'])
    expect(coerceTaskValue('number', 'abc')).toBe('abc')
  })
  it('refuses undeclared, read-only and unmappable fields', () => {
    const r = mapTaskValues({ resolution: 'x', assignee_id: ME, locked: 'y', files: 'z' }, fields)
    expect(Object.keys(r.errors).sort()).toEqual(['assignee_id', 'files', 'locked'])
  })
})

describe('running a task action (as the viewer, through the task screen’s service)', () => {
  const complete = vi.fn(async (..._a: unknown[]) => ({ status: 'completed', outcome: 'Close', run_id: RUN, acted_as: 'assignee' }) as any)
  const claim = vi.fn(async () => ({ claimed: true }))
  const assign = vi.fn(async () => ({}))
  let rows: Parameters<typeof fakeDb>[0]
  beforeEach(() => {
    complete.mockClear(); claim.mockClear(); assign.mockClear(); audit.mockClear()
    rows = { runs: [{ id: RUN }], tasks: [{ id: TASK_A, status: 'todo', assignee_id: ME, created_at: '2026-01-01' }], metadata: { fields: [{ key: 'resolution', label: 'Resolution', type: 'textarea' }, { key: 'minutes', label: 'Minutes', type: 'number' }] } }
    Object.assign(taskActionDeps, { db: async () => fakeDb(rows).db, teams: async () => [], complete, claim, assign, kick: async () => undefined })
  })
  const resolved = { target_value: 'T-42', task_id: '', outcome: 'Close', comment: 'Fixed the printer', values: { resolution: 'Fixed the printer', minutes: '30' }, assign_to: '', on_behalf_note: '' }

  it('completes the matching task with the outcome, comment and typed values', async () => {
    const r = await runWorkflowTaskAction(ctx(['tasks.complete']), closeTicket, resolved, { kind: 'app', id: 'app-1', name: 'Support', rule: 'btn-x-0' })
    expect(r).toEqual({ status: 'completed', found: true, task_id: TASK_A, outcome: 'Close', run_id: RUN })
    expect(complete).toHaveBeenCalledWith(expect.anything(), TASK_A, { outcome: 'Close', notes: 'Fixed the printer', values: { resolution: 'Fixed the printer', minutes: 30 }, onBehalf: false, onBehalfNote: null })
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ objectType: 'app', objectId: 'app-1', metadata: expect.objectContaining({ task_id: TASK_A, operation: 'complete', fields: ['resolution', 'minutes'] }) }))
  })

  it('needs tasks.complete and a signed-in person (no anonymous, no credential without a user)', async () => {
    await expect(runWorkflowTaskAction(ctx([]), closeTicket, resolved, { kind: 'app', id: 'a' })).rejects.toMatchObject({ status: 403 })
    await expect(runWorkflowTaskAction(ctx(['tasks.complete'], { authKind: 'anonymous' } as never), closeTicket, resolved, { kind: 'form', id: 'f' })).rejects.toMatchObject({ status: 403 })
    await expect(runWorkflowTaskAction(ctx(['tasks.complete'], { actorId: null }), closeTicket, resolved, { kind: 'app', id: 'a' })).rejects.toMatchObject({ status: 403 })
    expect(complete).not.toHaveBeenCalled()
  })

  it('the task authorisation’s refusal stands (someone else’s task): nothing is borrowed from the app', async () => {
    const { ServiceError } = await import('@/lib/services/context')
    complete.mockRejectedValueOnce(ServiceError.forbidden('Forbidden: only the assignee (or their manager, or a manager of the workflow, acting on their behalf) can action this task'))
    rows.tasks = [{ id: TASK_B, status: 'todo', assignee_id: OTHER, created_at: '2026-01-01' }]
    await expect(runWorkflowTaskAction(ctx(['tasks.complete', 'apps.edit']), closeTicket, resolved, { kind: 'app', id: 'a' })).rejects.toMatchObject({ status: 403 })
    expect(complete).toHaveBeenCalledWith(expect.anything(), TASK_B, expect.objectContaining({ onBehalf: false }))
  })

  it('refuses values for fields the task does not declare — nothing is written', async () => {
    await expect(runWorkflowTaskAction(ctx(['tasks.complete']), { ...closeTicket, values: { ...closeTicket.values, assignee_id: '{{var.x}}' } }, { ...resolved, values: { ...resolved.values, assignee_id: OTHER } }, { kind: 'app', id: 'a' })).rejects.toMatchObject({ status: 400 })
    expect(complete).not.toHaveBeenCalled()
  })

  it('an invalid result from the task service (required field, wrong option) is an error', async () => {
    complete.mockResolvedValueOnce({ status: 'invalid', errors: { resolution: 'Resolution is required' } })
    await expect(runWorkflowTaskAction(ctx(['tasks.complete']), closeTicket, resolved, { kind: 'app', id: 'a' })).rejects.toThrow(/Resolution is required/)
  })

  it('no open task: message (default), ignore, or fail', async () => {
    rows.tasks = []
    expect(await runWorkflowTaskAction(ctx(['tasks.complete']), closeTicket, resolved, { kind: 'app', id: 'a' })).toEqual(noTaskResult({ if_none: 'message' }))
    expect((await runWorkflowTaskAction(ctx(['tasks.complete']), { ...closeTicket, none_message: 'Ticket has no open task' }, resolved, { kind: 'app', id: 'a' })).message).toBe('Ticket has no open task')
    expect(await runWorkflowTaskAction(ctx(['tasks.complete']), { ...closeTicket, if_none: 'ignore' }, resolved, { kind: 'app', id: 'a' })).toEqual({ status: 'not_found', found: false, task_id: null })
    await expect(runWorkflowTaskAction(ctx(['tasks.complete']), { ...closeTicket, if_none: 'fail' }, resolved, { kind: 'app', id: 'a' })).rejects.toMatchObject({ status: 404 })
    expect(complete).not.toHaveBeenCalled()
  })

  it('claims through claimTask and reassigns through assignTask (their own rules)', async () => {
    const claimCfg = taskActionConfigSchema.parse({ operation: 'claim', target: closeTicket.target })
    expect(await runWorkflowTaskAction(ctx(['tasks.complete']), claimCfg, resolved, { kind: 'app', id: 'a' })).toMatchObject({ status: 'claimed', task_id: TASK_A })
    expect(claim).toHaveBeenCalledWith(expect.anything(), TASK_A)
    const reassign = taskActionConfigSchema.parse({ operation: 'reassign', target: closeTicket.target, assign_to: '{{var.owner}}', comment: 'Escalated' })
    expect(await runWorkflowTaskAction(ctx(['tasks.complete']), reassign, { ...resolved, assign_to: OTHER, comment: 'Escalated' }, { kind: 'app', id: 'a' })).toMatchObject({ status: 'assigned' })
    expect(assign).toHaveBeenCalledWith(expect.anything(), TASK_A, { target_user_id: OTHER, reason: 'Escalated' })
  })

  it('acting on behalf is passed through to the task authorisation with its note', async () => {
    await runWorkflowTaskAction(ctx(['tasks.complete']), { ...closeTicket, on_behalf: true, on_behalf_note: '{{x}}' }, { ...resolved, on_behalf_note: 'Lead closed it' }, { kind: 'app', id: 'a' })
    expect(complete).toHaveBeenCalledWith(expect.anything(), TASK_A, expect.objectContaining({ onBehalf: true, onBehalfNote: 'Lead closed it' }))
  })
})

describe('apps: rule action, buttons and row actions', () => {
  const rule: AppRule = appRuleSchema.parse({ id: 'r1', when: { type: 'button_click' }, then: [{ type: 'task_action', ...closeTicket }] })

  it('is a governed server write: viewers never run it, slots are the config’s', () => {
    const a = rule.then[0]
    expect(isServerAction(a)).toBe(true)
    expect(WRITE_ACTIONS.has('task_action')).toBe(true)
    const facts = { can: () => true, formGrants: new Set<string>(), visibleReports: new Set<string>(), exists: { form: new Set<string>(), workflow: new Set<string>(), data_table: new Set<string>(), report: new Set<string>(), reference: new Set<string>() } }
    expect(ruleActionAllowed(a, facts as never, 'viewer')).toBe(false)
    expect(ruleActionAllowed(a, facts as never, 'contributor')).toBe(true)
    expect(serverSlots(a).map((s) => s.slot)).toEqual(taskActionSlots(closeTicket).map((s) => s.slot))
  })

  it('a task action button shows only for acting roles who may complete tasks', () => {
    const action = buttonActionSchema.parse({ kind: 'task_action', ...closeTicket })
    const facts = (perms: string[]) => ({ can: (p: string) => perms.includes(p), formGrants: new Set<string>(), visibleReports: new Set<string>(), exists: { form: new Set<string>(), workflow: new Set<string>(), data_table: new Set<string>(), report: new Set<string>(), reference: new Set<string>() } })
    expect(actionAllowed(action, facts(['tasks.complete']) as never, 'contributor')).toBe(true)
    expect(actionAllowed(action, facts(['tasks.complete']) as never, 'viewer')).toBe(false)
    expect(actionAllowed(action, facts([]) as never, 'contributor')).toBe(false)
  })

  it('rule problems name what is missing', () => {
    const bad = appRuleSchema.parse({ id: 'r2', when: { type: 'button_click' }, then: [{ type: 'task_action', ...closeTicket, outcome: '' }] })
    const problems = ruleProblems([bad], { vars: [], params: [], widgets: new Map(), filters: ['ticket'], pages: [] } as never)
    expect(problems.some((p) => /Choose the outcome/.test(p.message) && p.level === 'error')).toBe(true)
  })

  it('a Buttons widget task action derives a page rule: prompt → task action → success (only when found) → refresh', () => {
    const action = buttonActionSchema.parse({ kind: 'task_action', ...closeTicket, prompt: { title: 'Close the ticket', fields: [{ name: 'resolution', label: 'Resolution', kind: 'textarea' }] }, success_message: 'Ticket closed' })
    expect(derivesRule(action)).toBe(true)
    expect(buttonActions({ type: 'button_click', widget: 'acts', index: 0, label: 'Close ticket', action })).toEqual([])
    const [r] = derivedButtonRules({ widgets: [{ id: 'acts', type: 'actions', config: { buttons: [{ label: 'Close ticket', action }] } }] })
    const parsed = appRuleSchema.parse(r)
    expect(parsed.then.map((a) => a.type)).toEqual(['prompt', 'task_action', 'message', 'refresh'])
    expect(parsed.then[1]).toMatchObject({ type: 'task_action', operation: 'complete', outcome: 'Close', on_error: 'run' })
    expect(parsed.then[2]).toMatchObject({ text: 'Ticket closed', when: { conditions: [{ column: 'results.1.found', operator: 'eq', value: 'true' }] } })
  })

  it('tiles derive the same rule, are hidden (in place) from people who may not act on tasks, and pass the button check', () => {
    const action = buttonActionSchema.parse({ kind: 'task_action', ...closeTicket })
    const layout = { widgets: [{ id: 'quick', type: 'tiles', config: { tiles: [{ label: 'Open', action: { kind: 'open_url', url: '/x', new_tab: false } }, { label: 'Close ticket', action }] } }], rules: [] } as never
    const [r] = derivedButtonRules(layout)
    expect(r).toMatchObject({ id: 'btn-quick-1', name: 'Close ticket (tile)', when: { type: 'button_click', widget: 'quick', button: 1 } })
    expect(appRuleSchema.parse(r).then.map((a) => a.type)).toEqual(['task_action', 'message', 'refresh'])
    const facts = (perms: string[]) => ({ can: (p: string) => perms.includes(p), formGrants: new Set<string>(), visibleReports: new Set<string>(), exists: { form: new Set<string>(), workflow: new Set<string>([WF]), data_table: new Set<string>(), report: new Set<string>(), reference: new Set<string>() } })
    expect(buttonShown(layout, 'quick', 1, facts(['tasks.complete']) as never, 'contributor')).toBe(true)
    expect(buttonShown(layout, 'quick', 1, facts([]) as never, 'contributor')).toBe(false)
    expect(buttonShown(layout, 'quick', 1, facts(['tasks.complete']) as never, 'viewer')).toBe(false)
    const shown = presentLayout(layout, facts([]) as never, 'contributor')
    const tiles = (shown.widgets[0].config as { tiles: unknown[] }).tiles
    expect(tiles).toHaveLength(2)
    expect(isHiddenButton(tiles[1])).toBe(true)
  })

  it('a task action button is shown as older-style steps and moves into Rules unchanged', () => {
    const action = buttonActionSchema.parse({ kind: 'task_action', ...closeTicket, success_message: 'Ticket closed' })
    const widgets = [{ id: 'acts', type: 'actions', config: { buttons: [{ label: 'Close ticket', action }] } }]
    expect(canMoveToRules(action)).toBe(true)
    const legacy = legacyRuleOf(widgets, 'acts', 0)!
    expect(legacy.id).toBe('btn-acts-0')
    const moved = moveButtonToRules(widgets, [], 'acts', 0)!
    expect((moved.widgets[0].config as { buttons: Array<{ action: unknown }> }).buttons[0].action).toEqual({ kind: 'run_rules' })
    expect(moved.rules[0].then).toEqual(legacy.then)
    expect(derivedButtonRules({ widgets: moved.widgets })).toEqual([])
    // Tiles too.
    const tiles = [{ id: 'quick', type: 'tiles', config: { tiles: [{ label: 'Close', action }] } }]
    expect(moveButtonToRules(tiles, [], 'quick', 0)!.rules[0].then).toEqual(legacyRuleOf(tiles, 'quick', 0)!.then)
  })

  it('a grid row action reads the row ({{row.x}} → {{event.row.x}})', () => {
    const row = rowActionSchema.parse({ label: 'Approve', inline: true, action: { kind: 'task_action', operation: 'complete', target: { by: 'record', workflow_id: WF, variable: 'row_id', value: '{{row.id}}' }, outcome: 'Approve', values: { note: '{{row.note}}' } } })
    const [r] = derivedButtonRules({ widgets: [{ id: 'grid', type: 'data_grid', config: { row_actions: [row] } }] })
    const task = appRuleSchema.parse(r).then[0]
    expect(task).toMatchObject({ type: 'task_action', target: { value: '{{event.row.id}}' }, values: { note: '{{event.row.note}}' } })
  })
})

describe('forms: an after-submit bar button action', () => {
  it('normalises the config and flags an incomplete one', () => {
    const [b] = normalizeFormButtons([{ id: 'submit', label: 'Close ticket', kind: 'submit', style: 'primary', actions: [{ type: 'task_action', task_action: { ...closeTicket, target: { ...closeTicket.target, value: '{{ticket_id}}' } } }] }])
    expect(b.actions?.[0]).toMatchObject({ type: 'task_action', task_action: { operation: 'complete', target: { value: '{{ticket_id}}' } } })
    expect(buttonProblems([b])).toEqual({})
    const [c] = normalizeFormButtons([{ id: 'submit', label: 'Close', kind: 'submit', style: 'primary', actions: [{ type: 'task_action', task_action: { ...closeTicket, outcome: '' } }] }])
    expect(buttonProblems([c]).submit).toMatch(/outcome/)
    // Cancel buttons can't act on tasks.
    const [d] = normalizeFormButtons([{ id: 'cancel', label: 'Cancel', kind: 'cancel', style: 'secondary', actions: [{ type: 'task_action', task_action: closeTicket }] }])
    expect(d.actions ?? []).toEqual([])
  })

  it('runs as the submitter after the submission; failures become a note, never a failed submission', async () => {
    const complete = vi.fn(async () => { const { ServiceError } = await import('@/lib/services/context'); throw ServiceError.forbidden('Forbidden: only the assignee can action this task') })
    Object.assign(taskActionDeps, { db: async () => fakeDb({ runs: [{ id: RUN }], tasks: [{ id: TASK_A, status: 'todo', assignee_id: OTHER }], metadata: { fields: [{ key: 'resolution', type: 'textarea' }, { key: 'minutes', type: 'number' }] } }).db, teams: async () => [], complete })
    const { runFormTaskActions } = await import('@/lib/services/form-submissions')
    const action = { type: 'task_action' as const, task_action: { ...closeTicket, comment: null, target: { ...closeTicket.target, value: '{{ticket_id}}' } as never, values: { resolution: '{{resolution}}' } } }
    const notes = await runFormTaskActions(ctx(['tasks.complete']), [action], { values: { ticket_id: 'T-42', resolution: 'Done' } }, { id: 'form-1', name: 'Close ticket' })
    expect(complete).toHaveBeenCalledWith(expect.anything(), TASK_A, expect.objectContaining({ outcome: 'Close', values: { resolution: 'Done' } }))
    expect(notes).toEqual([{ text: 'Your answers were saved, but the workflow task was not updated: Forbidden: only the assignee can action this task', tone: 'info' }])
    // Anonymous visitors never act on tasks.
    expect(await runFormTaskActions(ctx([], { authKind: 'anonymous' } as never), [action], { values: {} }, { id: 'form-1', name: 'x' })).toEqual([])
  })
})

describe('support ticket, end to end through the app action endpoint', () => {
  it('"Close ticket" on the ticket page completes the ticket run’s Resolve task with the mapped resolution', async () => {
    const { appActionDeps, runAppRuleAction } = await import('@/lib/services/app-rule-actions')
    const action = buttonActionSchema.parse({ kind: 'task_action', ...closeTicket, values: { resolution: '{{prompt.resolution}}' }, prompt: { title: 'Close the ticket', fields: [{ name: 'resolution', label: 'Resolution', kind: 'textarea' }] }, success_message: 'Ticket closed' })
    const [derived] = derivedButtonRules({ widgets: [{ id: 'ticket_actions', type: 'actions', config: { buttons: [{ label: 'Close ticket', action }] } }] })
    const rule = appRuleSchema.parse(derived)
    const complete = vi.fn(async () => ({ status: 'completed', outcome: 'Close', run_id: RUN, acted_as: 'assignee' }))
    const seen: unknown[] = []
    Object.assign(taskActionDeps, {
      db: async () => { const f = fakeDb({ runs: [{ id: RUN }], tasks: [{ id: TASK_A, status: 'in_progress', assignee_id: ME, created_at: '2026-01-01' }], metadata: { fields: [{ key: 'resolution', label: 'Resolution', type: 'textarea', required: true }] } }); seen.push(f.calls); return f.db },
      teams: async () => [], complete, kick: async () => undefined,
    })
    Object.assign(appActionDeps, {
      loadRule: async () => ({ db: {}, app: { id: 'app-support', name: 'Support desk' }, page: { id: 'page-ticket', title: 'Ticket' }, role: 'contributor', viewer: { userId: ME, teamIds: [], roleIds: [] }, rule }),
      facts: async () => ({ can: () => true, formGrants: new Set(), visibleReports: new Set(), exists: { form: new Set(), workflow: new Set([WF]), data_table: new Set(), report: new Set(), reference: new Set() } }),
      rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
      cache: async () => null,
    })
    // The browser sends only the slot values ({{filter.ticket}} → the page's ticket; the prompt's answer), never the workflow or step.
    const out = await runAppRuleAction(ctx(['tasks.complete', 'apps.view']), 'support', {
      page: 'ticket', rule_id: rule.id, path: 'then.1', idempotency_key: 'close-ticket-1',
      values: { 'target.value': 'T-42', outcome: 'Close', comment: 'Replaced the toner', 'values.resolution': 'Replaced the toner', workflow_id: OTHER, 'target.variable': 'evil' } as never,
    })
    expect(out).toEqual({ type: 'task_action', result: { status: 'completed', found: true, task_id: TASK_A, outcome: 'Close', run_id: RUN } })
    expect(complete).toHaveBeenCalledWith(expect.anything(), TASK_A, { outcome: 'Close', notes: 'Replaced the toner', values: { resolution: 'Replaced the toner' }, onBehalf: false, onBehalfNote: null })
    const runQuery = (seen[0] as Array<{ table: string; ops: Array<[string, unknown[]]> }>).find((c) => c.table === 'workflow_runs')!
    expect(runQuery.ops).toEqual(expect.arrayContaining([['eq', ['workflow_id', WF]], ['contains', ['variables', { ticket_id: 'T-42' }]]]))
    // A read-only app role never runs it.
    Object.assign(appActionDeps, { loadRule: async () => ({ db: {}, app: { id: 'app-support', name: 'Support desk' }, page: null, role: 'viewer', viewer: { userId: ME, teamIds: [], roleIds: [] }, rule }) })
    await expect(runAppRuleAction(ctx(['tasks.complete', 'apps.view']), 'support', { rule_id: rule.id, path: 'then.1', idempotency_key: 'close-ticket-2', values: {} })).rejects.toMatchObject({ status: 403 })
  })
})
