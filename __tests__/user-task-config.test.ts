/**
 * The User Task step's settings (components/automations/user-task-config.tsx)
 * after the config panel was laid out in sections: every config key the
 * panel wrote before is still written, under the same name, and a saved
 * config loads with every value in place (sections, summaries, the
 * instructions preview, the assignee list). No key was added or renamed,
 * so saved workflows load identically.
 */
import { readFileSync } from 'fs'
import path from 'path'
import { describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

/* eslint-disable @typescript-eslint/no-explicit-any -- config fixtures */

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/server-read', () => ({ serverRead: vi.fn(async () => ({ data: [] })) }))

const { UserTaskConfig } = await import('@/components/automations/user-task-config')
const { instructionsPreviewHtml } = await import('@/components/automations/task-instructions-input')

const src = readFileSync(path.join(process.cwd(), 'components/automations/user-task-config.tsx'), 'utf8')
const picker = readFileSync(path.join(process.cwd(), 'components/automations/assignee-targets-picker.tsx'), 'utf8')

/** Every key the User Task panel wrote before the redesign (node-config-panel.tsx at 8f0c56c3b). */
const KEYS_WRITTEN_BEFORE = [
  'allow_invite_on_redirect', 'allow_redirect', 'completion_rule', 'custom_rule_expression', 'custom_rule_outcome', 'due_date', 'due_date_mode',
  'due_offset_amount', 'due_offset_unit', 'escalate_after_minutes', 'escalation_enabled', 'escalation_team_id', 'escalation_type', 'escalation_user_id',
  'form_type', 'form_url', 'min_responses', 'notification_template_id', 'outcomes', 'queue_behaviour', 'redirect_assignment_mode', 'redirect_invite_role',
  'redirect_recipient_limit', 'redirect_recipient_limit_mode', 'reminders', 'task_description', 'task_priority', 'task_title',
]

function render(config: Record<string, any>, extra: Record<string, any> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const updates: any[] = []
  const out = renderToStaticMarkup(h(QueryClientProvider, { client }, h(UserTaskConfig, {
    config,
    onUpdate: (k: string, v: any) => updates.push([k, v]),
    onBatchUpdate: (u: any) => updates.push(u),
    extraVariables: [],
    emailTemplates: [{ id: 'tpl-1', name: 'Approval request', subject: 'Please approve' }],
    formSection: h('div', { 'data-form-section-stub': '' }, 'form designer'),
    ...extra,
  })))
  return { out, updates }
}

describe('User Task config keys', () => {
  it.each(KEYS_WRITTEN_BEFORE)('still writes %s', (key) => {
    expect(src).toMatch(new RegExp(`onUpdate\\('${key}'|\\b${key}: `))
  })

  it('still writes the notification template mapping, the task rules and the assignee list', () => {
    expect(src).toContain('notification_template_variables:')
    expect(src).toContain('_notification_template_variables:')
    expect(src).toMatch(/<TaskRulesBuilder config=\{config\}[^>]*onUpdate=\{onUpdate\}/)
    expect(src).toMatch(/<AssigneeTargetsPicker config=\{config\}[^>]*onBatchUpdate=\{onBatchUpdate\}/)
    expect(picker).toContain('assigneesUpdate(config, next)')
    expect(picker).toContain('assignees_mode: m')
  })

  it('renders without writing anything (loading a saved workflow never changes it)', () => {
    const { updates } = render(FULL)
    expect(updates).toEqual([])
  })
})

const FULL = {
  task_title: 'Approve {{request_ref}}',
  task_description: '<p><strong>{{request_ref}}</strong> needs your approval.</p>',
  task_priority: 'high',
  due_date_mode: 'relative', due_offset_amount: 5, due_offset_unit: 'hours',
  assignees: [{ type: 'variable', value: '{{finance_team_ids}}' }, { type: 'initiator_manager' }],
  assignment_type: 'multiple',
  assignees_mode: 'everyone',
  completion_rule: 'consensus', min_responses: 3,
  queue_behaviour: 'queue',
  outcomes: ['Approve', 'Send back', 'Decline'],
  form_type: 'url', form_url: 'https://forms.example.com/review?task_id={{user_task_id}}',
  notification_template_id: 'tpl-1',
  reminders: [{ offset_minutes: 1440 }, { offset_minutes: 120 }],
  escalation_enabled: true, escalate_after_minutes: 90, escalation_type: 'team', escalation_team_id: 'team-1',
  allow_redirect: true, redirect_assignment_mode: 'many', redirect_recipient_limit_mode: 'capped', redirect_recipient_limit: 4,
  allow_invite_on_redirect: true, redirect_invite_role: 'member',
}

describe('User Task config loads every saved value', () => {
  const { out } = render(FULL)

  it('lays the settings out in sections, Notifications and Advanced closed', () => {
    const order = [...out.matchAll(/data-config-section="([a-z]+)" data-open="(true|false)"/g)].map((m) => `${m[1]}:${m[2]}`)
    expect(order).toEqual(['task:true', 'assignment:true', 'outcomes:true', 'form:true', 'notifications:false', 'advanced:false'])
  })

  it('task: priority, due date, instructions preview with chips', () => {
    expect(out).toMatch(/<option value="high" selected="">High<\/option>/)
    expect(out).toContain('value="5"')
    expect(out).toMatch(/<option value="hours" selected="">Hours<\/option>/)
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*data-value="relative"/)
    expect(out).toContain('data-task-instructions="preview"')
    expect(out).toContain('<strong><span class="')
    expect(out).toContain('data-instructions-var="">request_ref</span>')
    expect(out).not.toContain('&lt;p&gt;')
  })

  it('assignment: the list as chips, everyone mode, consensus and queue behaviour', () => {
    expect(out).toContain('data-assignee-extra-chip="variable"')
    expect(out).toContain('{{finance_team_ids}}')
    expect(out).toMatch(/data-assignees-mode="everyone"[^>]*checked=""/)
    expect(out).not.toMatch(/data-assignees-mode="claim"[^>]*checked=""/)
    expect(out).toMatch(/<option value="consensus" selected="">/)
    expect(out).toContain('value="3"')
    expect(out).toMatch(/<option value="queue" selected="">/)
    // The migration note is gone; adding a variable is one link, not a second always-visible input.
    expect(out).not.toContain('single-assignee')
    expect(out).toContain('data-assignee-add="variable"')
    expect(out).not.toContain('data-assignee-add-variable')
  })

  it('outcomes, external form', () => {
    for (const o of ['Approve', 'Send back', 'Decline']) expect(out).toContain(`value="${o}"`)
    expect(out).toMatch(/role="radio" aria-checked="true"[^>]*data-value="url"/)
    expect(out).toContain('data-form-section-stub')
  })

  it('notifications (closed, still mounted): template, reminders, escalation, and a summary', () => {
    expect(out).toMatch(/<option value="tpl-1" selected="">Approval request<\/option>/)
    expect(out).toContain('value="24"')
    expect(out).toContain('value="2"')
    expect(out).toContain('value="90"')
    expect(out).toMatch(/<option value="team" selected="">Team<\/option>/)
    expect(out).toContain('Approval request · 2 reminders · escalates to a team')
  })

  it('advanced (closed, still mounted): redirect settings and a summary', () => {
    expect(out).toMatch(/<option value="many" selected="">Many people<\/option>/)
    expect(out).toMatch(/<option value="capped" selected="">Up to a number<\/option>/)
    expect(out).toContain('value="4"')
    expect(out).toMatch(/<option value="member" selected="">Member<\/option>/)
    expect(out).toContain('Can redirect to many people · invite by email')
  })

  it('a legacy single-assignee config loads as the list, with no migration note', () => {
    const legacy = render({ task_title: 'Approve', assignment_type: 'individual', assignee_variable: '{{manager_id}}', outcomes: ['Approve', 'Decline'] })
    expect(legacy.out).toContain('{{manager_id}}')
    expect(legacy.out).not.toContain('single-assignee')
    expect(legacy.updates).toEqual([])
  })
})

describe('instructions preview', () => {
  it('sanitises, keeps plain text line breaks and draws variables as chips (not inside attributes)', () => {
    expect(instructionsPreviewHtml('')).toBe('')
    expect(instructionsPreviewHtml('Line 1\nHi {{name}}')).toMatch(/^Line 1<br>Hi <span class="[^"]+" data-instructions-var="">name<\/span>$/)
    expect(instructionsPreviewHtml('<a href="https://x.example/{{id}}">open {{id}}</a>')).toContain('href="https://x.example/{{id}}"')
    expect(instructionsPreviewHtml('<script>alert(1)</script><p>ok</p>')).not.toContain('<script')
    expect(instructionsPreviewHtml('Total: {{= SUM(a, b) }}')).toContain('data-instructions-expr="">ƒ SUM(a, b)</span>')
  })
})
