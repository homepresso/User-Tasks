'use client'

import { useState, type ReactNode } from 'react'
import { Bell, ClipboardList, FileText, GitBranch, Plus, SlidersHorizontal, Users, X } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Select } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { AutocompleteSelect } from '@/components/ui/autocomplete-select'
import { QUEUE_BEHAVIOURS, QUEUE_BEHAVIOUR_LABELS, normaliseQueueBehaviour } from '@/lib/tasks/queue-rules'
import {
  ASSIGNEE_MODE_LABELS, describeAssigneeTarget, effectiveAssigneeTargets, mayResolveToSeveral, normaliseAssigneeMode, usesAssigneeList,
  type AssigneeTarget,
} from '@/lib/tasks/multi-assignee'
import { joinSummary } from '@/lib/config-sections'
import { VariableInput } from './variable-input'
import { EmailTemplateMapping } from './email-template-mapping'
import { AssigneeTargetsPicker } from './assignee-targets-picker'
import { TaskRulesBuilder } from './task-rules-builder'
import { TaskInstructionsInput } from './task-instructions-input'
import { useDirectoryCapabilities } from './aad-group-assignment'
import { useRoleOptions, useTeamOptions, useUserOptions } from './config-options'
import { ConfigField, ConfigHint, ConfigSection, InfoTip, configLabelClass } from './config-section'

/* eslint-disable @typescript-eslint/no-explicit-any -- node config is loosely typed */

const OUTCOME_COLORS = ['var(--theme-chart-1)', 'var(--theme-chart-2)', 'var(--theme-chart-3)', 'var(--theme-chart-4)', 'var(--theme-chart-5)', 'var(--theme-chart-6)', 'var(--theme-chart-7)', 'var(--theme-chart-8)']
const PRIORITY_LABELS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' }
const COMPLETION_LABELS: Record<string, string> = {
  first_response: 'First response (any one person)',
  all_complete: 'All must complete',
  consensus: 'Consensus (majority vote on same outcome)',
  unanimous: 'Unanimous (all must choose same outcome)',
  custom: 'Custom rule',
}
const COMPLETION_HINTS: Record<string, string> = {
  all_complete: 'The workflow resumes after the last person responds.',
  consensus: 'Most votes wins; a tie goes to the first response.',
  unanimous: 'Everyone responds; without agreement the most chosen outcome wins.',
  custom: 'Decide with expressions.',
}

/** "in 3 days", "on {{due}}", "No due date": the Task section's summary. */
function dueSummary(config: Record<string, any>): string {
  const mode = config.due_date_mode ?? 'relative'
  if (mode === 'none') return 'No due date'
  if (mode === 'absolute') return config.due_date ? `Due ${config.due_date}` : 'Fixed due date'
  const amount = config.due_offset_amount ?? 3
  const unit = String(config.due_offset_unit ?? 'days')
  return `Due in ${amount} ${amount === 1 ? unit.replace(/s$/, '') : unit}`
}

/** "Assigned to {{manager_id}} · one person claims it". */
function assignmentSummary(config: Record<string, any>, targets: AssigneeTarget[], names: Parameters<typeof describeAssigneeTarget>[1]): string {
  if (targets.length === 0) return 'Not assigned yet'
  const parts = targets.map((t) => (t.type === 'variable' ? t.value : describeAssigneeTarget(t, names)))
  const who = parts.length > 2 ? `${parts.slice(0, 2).join(', ')} +${parts.length - 2}` : parts.join(', ')
  const mode = mayResolveToSeveral(targets) ? ASSIGNEE_MODE_LABELS[normaliseAssigneeMode(config.assignees_mode)].toLowerCase() : ''
  return joinSummary(`Assigned to ${who}`, mode)
}

function notificationsSummary(config: Record<string, any>, emailTemplates: Array<{ id: string; name: string }>): string {
  const reminders = Array.isArray(config.reminders) ? config.reminders.length : 0
  const template = config.notification_template_id ? emailTemplates.find((t) => t.id === config.notification_template_id)?.name ?? 'Custom notification' : 'Default notification'
  return joinSummary(
    template,
    reminders ? `${reminders} reminder${reminders === 1 ? '' : 's'}` : 'No reminders',
    config.escalation_enabled ? `escalates to ${config.escalation_type === 'individual' ? 'a user' : config.escalation_type === 'team' ? 'a team' : 'the manager'}` : '',
  )
}

function formSummary(config: Record<string, any>): string {
  const external = config.form_type === 'url' ? 'external form' : ''
  if (config.form_id) return joinSummary('Linked form', external)
  const fields = Array.isArray(config.fields) ? config.fields.length : 0
  return joinSummary(fields ? `${fields} field${fields === 1 ? '' : 's'}` : 'No form fields', external)
}

/**
 * The User Task step's settings, in sections: Task · Assignment · Outcomes ·
 * Form · Notifications · Advanced (lib/workflow-engine.ts "user_task"). Every
 * config key is written exactly as before; only the layout changed.
 */
export function UserTaskConfig({ config, onUpdate, onBatchUpdate, extraVariables, emailTemplates, templateCandidates = [], formSection, workflowId, emailSampleVariables }: {
  /** The Form section (designer, saved forms) — components/forms/node-form-section. */
  formSection: ReactNode
  config: Record<string, any>
  onUpdate: (key: string, value: any) => void
  onBatchUpdate: (updates: Record<string, any>) => void
  extraVariables: { name: string; group: string }[]
  emailTemplates: Array<{ id: string; name: string; subject: string }>
  templateCandidates?: string[]
  /** The notification template preview: this workflow's recent runs and sample values. */
  workflowId?: string | null
  emailSampleVariables?: Record<string, unknown>
}) {
  const { data: users } = useUserOptions('all-users')
  const { data: teams } = useTeamOptions('all-teams')
  const { data: roles } = useRoleOptions('all-roles')
  const directoryCapabilities = useDirectoryCapabilities()
  // The completion rule matters only when several people respond (a claimed task: the claimer's response).
  const assigneeTargets = effectiveAssigneeTargets(config)
  const showCompletionRule = usesAssigneeList(config)
    ? mayResolveToSeveral(assigneeTargets) && config.assignees_mode === 'everyone'
    : true
  // Task rules (the advanced alternative to the completion rule) open on request until they are set.
  const [showTaskRules, setShowTaskRules] = useState(false)

  const reminders = (config.reminders ?? []) as { offset_minutes: number }[]
  const outcomes = (config.outcomes ?? []) as string[]
  const names = {
    users: new Map((users ?? []).map((u: any) => [u.id, u.display_name ?? u.email ?? u.id])),
    teams: new Map((teams ?? []).map((t: any) => [t.id, t.name ?? t.id])),
    roles: new Map((roles ?? []).map((r: any) => [r.id, r.name ?? r.slug ?? r.id])),
  }
  const scope = 'user_task'

  return (
    <div className="space-y-4" onPointerDown={(e) => e.stopPropagation()} data-user-task-config="">
      {/* ─── Task ─── */}
      <ConfigSection id="task" scope={scope} title="Task" icon={<ClipboardList />}
        summary={joinSummary(config.task_title || 'No title', `${PRIORITY_LABELS[config.task_priority ?? 'medium'] ?? (String(config.task_priority ?? '').includes('{{') ? 'Variable' : 'Medium')} priority`, dueSummary(config))}>
        <ConfigField label="Task title" bind="aria">
          <VariableInput value={config.task_title ?? ''} onChange={v => onUpdate('task_title', v)}
            placeholder="e.g. Review {{task.title}}" extraVariables={extraVariables} />
        </ConfigField>

        <TaskInstructionsInput value={config.task_description ?? ''} onChange={(value) => onUpdate('task_description', value)} extraVariables={extraVariables} />

        <ConfigField label="Priority">
          {/* A {{variable}} priority (e.g. a decision table output) is resolved at run time; see lib/task-fields normalizeTaskPriority. */}
          <Select value={PRIORITY_LABELS[config.task_priority ?? 'medium'] ? (config.task_priority ?? 'medium') : '__variable'}
            onChange={e => onUpdate('task_priority', e.target.value === '__variable' ? '{{priority}}' : e.target.value)}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
            <option value="__variable">From a variable…</option>
          </Select>
          {!PRIORITY_LABELS[config.task_priority ?? 'medium'] && (
            <div className="mt-2">
              <VariableInput value={config.task_priority ?? ''} onChange={v => onUpdate('task_priority', v)} ariaLabel="Priority variable"
                placeholder="{{priority}}: low, medium, high or critical" extraVariables={extraVariables} />
            </div>
          )}
        </ConfigField>

        <ConfigField label="Due date" bind="group">
          <div className="space-y-2">
            <SegmentedControl
              size="sm"
              aria-label="Due date"
              className="w-full [&>button]:flex-1"
              value={(config.due_date_mode ?? 'relative') as 'absolute' | 'relative' | 'none'}
              onValueChange={(v) => onUpdate('due_date_mode', v)}
              options={[{ value: 'relative', text: 'Relative' }, { value: 'absolute', text: 'Fixed date' }, { value: 'none', text: 'No due date' }]}
            />
            {config.due_date_mode === 'absolute' && (
              <VariableInput value={config.due_date ?? ''} onChange={v => onUpdate('due_date', v)} ariaLabel="Due date"
                placeholder="2026-12-31 or {{variable}}" extraVariables={extraVariables} />
            )}
            {(config.due_date_mode ?? 'relative') === 'relative' && (
              <div className="flex items-center gap-2">
                <Input type="number" value={config.due_offset_amount ?? 3} aria-label="Due after"
                  onChange={e => onUpdate('due_offset_amount', Number(e.target.value))}
                  className="w-20" size="sm" min={1} />
                <Select value={config.due_offset_unit ?? 'days'} aria-label="Unit"
                  onChange={e => onUpdate('due_offset_unit', e.target.value)}
                  size="sm" wrapperClassName="flex-1">
                  <option value="minutes">Minutes</option>
                  <option value="hours">Hours</option>
                  <option value="days">Days</option>
                  <option value="weeks">Weeks</option>
                </Select>
                <span className="text-2xs text-fg-muted">after creation</span>
              </div>
            )}
          </div>
        </ConfigField>
      </ConfigSection>

      {/* ─── Assignment: any number of people, teams, roles, groups, everyone (lib/tasks/multi-assignee.ts) ─── */}
      <ConfigSection id="assignment" scope={scope} title="Assignment" icon={<Users />}
        summary={assignmentSummary(config, assigneeTargets, names)}>
        <ConfigField label="Assign to" bind="group" learnMoreHref="/docs/tasks/assignment-and-slas"
          info={<>
            <p>Add any mix of people, teams, roles, the starter&apos;s manager, everyone in the workspace, or people from a variable (a user id, an email, or a list of them).</p>
            <p>When it can reach several people, choose whether one person claims it (it shows as Queued with Claim, and the first to claim it becomes the assignee) or everyone gets it and the completion rule decides when it is done.</p>
          </>}>
          <AssigneeTargetsPicker config={config} users={users ?? []} teams={teams ?? []} roles={roles ?? []}
            capabilities={directoryCapabilities} extraVariables={extraVariables} onBatchUpdate={onBatchUpdate} />
        </ConfigField>

        {/* ─── Completion: the simple rule, or task rules (advanced) ─── */}
        {showCompletionRule && (config.task_rules || showTaskRules ? (
          <ConfigField label="Task rules" bind="group" learnMoreHref="/docs/tasks/task-rules"
            info="Decide when the task is done and with which outcome: counts, majorities, qualified approvers, vetoes, approval levels and deadlines."
            aside={!config.task_rules ? <button type="button" className="text-2xs font-medium text-primary-text underline-offset-4 hover:underline" onClick={() => setShowTaskRules(false)}>Use a simple rule</button> : undefined}>
            <TaskRulesBuilder config={config} users={users ?? []} teams={teams ?? []} roles={roles ?? []} onUpdate={onUpdate} />
          </ConfigField>
        ) : (
          <ConfigField label="Completion rule" hint={COMPLETION_HINTS[config.completion_rule ?? 'first_response']}
            info="When several people are assigned, how the task is considered complete."
            learnMoreHref="/docs/tasks/completion-settings"
            aside={<button type="button" className="text-2xs font-medium text-primary-text underline-offset-4 hover:underline" onClick={() => setShowTaskRules(true)} data-task-rules-open="">Use task rules</button>}>
            <Select value={config.completion_rule ?? 'first_response'}
              onChange={e => onUpdate('completion_rule', e.target.value)}>
              {Object.entries(COMPLETION_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </ConfigField>
        ))}

        {showCompletionRule && !config.task_rules && !showTaskRules && config.completion_rule === 'consensus' && (
          <div className="flex items-center gap-2">
            <label htmlFor="user-task-min-responses" className="text-xs text-fg">Minimum responses</label>
            <Input id="user-task-min-responses" type="number" value={config.min_responses ?? 2}
              onChange={e => onUpdate('min_responses', Number(e.target.value))}
              className="w-16" size="sm" min={1} />
          </div>
        )}

        {showCompletionRule && !config.task_rules && !showTaskRules && config.completion_rule === 'custom' && (
          <div className="space-y-3 rounded-lg bg-subtle p-2.5">
            <ConfigField label="Complete when" bind="aria">
              <VariableInput value={config.custom_rule_expression ?? ''}
                onChange={v => onUpdate('custom_rule_expression', v)}
                placeholder='e.g. {{=AND(response_count >= 3, outcome_approve_count >= 2)}}'
                extraVariables={[
                  ...extraVariables,
                  { name: 'response_count', group: 'Task Rule' },
                  { name: 'assignee_count', group: 'Task Rule' },
                  { name: 'outcome_counts', group: 'Task Rule' },
                ]} />
            </ConfigField>
            <ConfigField label="Winning outcome" bind="aria">
              <VariableInput value={config.custom_rule_outcome ?? ''}
                onChange={v => onUpdate('custom_rule_outcome', v)}
                placeholder='e.g. {{=IF(outcome_approve_count > outcome_reject_count, "Approved", "Rejected")}}'
                extraVariables={extraVariables} />
            </ConfigField>
          </div>
        )}

        {/* ─── Queue behaviour (overrides the assignee's queue rules) ─── */}
        <ConfigField label="Queue behaviour"
          info="Queued tasks show as Queued in the assignee's task list until they accept or decline. By default the assignee's own queue rules decide."
          learnMoreHref="/docs/tasks#task-queue-rules">
          <Select
            value={normaliseQueueBehaviour(config.queue_behaviour)}
            onChange={(e) => onUpdate('queue_behaviour', e.target.value === 'rules' ? undefined : e.target.value)}
            options={QUEUE_BEHAVIOURS.map((value) => ({ value, label: QUEUE_BEHAVIOUR_LABELS[value] }))}
            data-queue-behaviour
          />
        </ConfigField>
      </ConfigSection>

      {/* ─── Outcomes ─── */}
      <ConfigSection id="outcomes" scope={scope} title="Outcomes" icon={<GitBranch />}
        summary={outcomes.length ? outcomes.join(' · ') : 'No outcomes'}
        aside={<InfoTip label="About outcomes">
          <p>The workflow pauses until the task is actioned, then follows the branch of the chosen outcome. Connect each outcome port on the canvas.</p>
          <p>Later steps can read <code className="text-primary-text">{'{{outcome}}'}</code>, <code className="text-primary-text">{'{{outcome_notes}}'}</code>, <code className="text-primary-text">{'{{actioned_by}}'}</code> and <code className="text-primary-text">{'{{task_data.<key>}}'}</code>.</p>
        </InfoTip>}>
        <div className="space-y-1.5" role="group" aria-label="Outcomes">
          {outcomes.map((outcome, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: OUTCOME_COLORS[i % 8] }} aria-hidden="true" />
              <Input value={outcome} aria-label={`Outcome ${i + 1}`}
                onChange={e => {
                  const updated = [...(config.outcomes ?? [])]
                  updated[i] = e.target.value
                  onUpdate('outcomes', updated)
                }}
                className="flex-1" size="sm" placeholder={`Outcome ${i + 1}`} />
              {outcomes.length > 1 && (
                <IconButton size="sm" label="Remove outcome" icon={<X />} className="shrink-0" onClick={() => onUpdate('outcomes', (config.outcomes ?? []).filter((_: any, j: number) => j !== i))} />
              )}
            </div>
          ))}
          <Button variant="secondary" size="sm" className="w-full"
            onClick={() => onUpdate('outcomes', [...(config.outcomes ?? []), `Outcome ${(config.outcomes ?? []).length + 1}`])} leadingIcon={<Plus />}>
            Add outcome
          </Button>
        </div>
        <ConfigHint>Each outcome adds a branch on the canvas.</ConfigHint>
      </ConfigSection>

      {/* ─── Form (fields, grid layout, theme) and an external form ─── */}
      <ConfigSection id="form" scope={scope} title="Form" icon={<FileText />} summary={formSummary(config)}>
        <div>{formSection}</div>
        <ConfigField label="External form" bind="group" optional>
          <div className="space-y-2">
            <SegmentedControl
              size="sm"
              aria-label="External form"
              className="w-full [&>button]:flex-1"
              value={config.form_type === 'url' ? 'url' : 'none'}
              onValueChange={(v) => onUpdate('form_type', v)}
              options={[{ value: 'none', text: 'None' }, { value: 'url', text: 'Custom URL' }]}
            />
            {config.form_type === 'url' && (
              <ConfigField label="Form URL" bind="aria"
                hint={<>Can use <code className="text-primary-text">{'{{user_task_id}}'}</code> and <code className="text-primary-text">{'{{event_id}}'}</code>.</>}>
                <VariableInput value={config.form_url ?? ''} onChange={v => onUpdate('form_url', v)}
                  placeholder="https://forms.example.com/review?task_id={{user_task_id}}" extraVariables={extraVariables} />
              </ConfigField>
            )}
          </div>
        </ConfigField>
      </ConfigSection>

      {/* ─── Notifications, reminders, escalation ─── */}
      <ConfigSection id="notifications" scope={scope} title="Notifications" icon={<Bell />} defaultOpen={false}
        summary={notificationsSummary(config, emailTemplates)}>
        <ConfigField label="Assignment notification" hint="The template's subject and plain-text body become the in-app notification.">
          <Select value={config.notification_template_id ?? ''} onChange={e => onBatchUpdate({ notification_template_id: e.target.value || undefined, _notification_template_variables: undefined })}>
            <option value="">Default task notification</option>
            {emailTemplates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </Select>
        </ConfigField>
        {config.notification_template_id && (
          <EmailTemplateMapping
            noun="Notification template"
            templateId={String(config.notification_template_id)}
            snapshot={config._notification_template_variables}
            mappings={config.notification_template_variables}
            onChange={({ mappings, snapshot }) => onBatchUpdate({ ...(mappings !== undefined ? { notification_template_variables: Object.keys(mappings).length ? mappings : undefined } : {}), ...(snapshot !== undefined ? { _notification_template_variables: snapshot } : {}) })}
            candidates={templateCandidates}
            extraVariables={extraVariables}
            workflowId={workflowId}
            sampleVariables={emailSampleVariables}
          />
        )}

        <ConfigField label="Reminders" bind="group">
          <div className="space-y-1.5">
            {reminders.map((r, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input type="number" value={r.offset_minutes / 60} className="w-16" size="sm" aria-label={`Reminder ${i + 1}: hours before due`}
                  onChange={e => {
                    const updated = [...reminders]
                    updated[i] = { offset_minutes: Number(e.target.value) * 60 }
                    onUpdate('reminders', updated)
                  }} />
                <span className="text-2xs text-fg-muted">hours before due</span>
                <IconButton size="sm" label="Remove reminder" icon={<X />} onClick={() => onUpdate('reminders', reminders.filter((_, j) => j !== i))} />
              </div>
            ))}
            <Button variant="secondary" size="sm" className="w-full"
              onClick={() => onUpdate('reminders', [...reminders, { offset_minutes: 1440 }])} leadingIcon={<Plus />}>
              Add reminder
            </Button>
          </div>
        </ConfigField>

        <div data-config-field="">
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={!!config.escalation_enabled} onChange={e => onUpdate('escalation_enabled', e.target.checked)} />
            <span className="text-xs font-medium text-fg">Escalate if not actioned by the due date</span>
          </label>
          {config.escalation_enabled && (
            <div className="mt-2 space-y-3 rounded-lg bg-subtle p-2.5">
              <div>
                <label htmlFor="user-task-escalate-after" className={configLabelClass}>Escalate after</label>
                <div className="flex items-center gap-1.5">
                  <Input id="user-task-escalate-after" type="number" value={config.escalate_after_minutes ?? 60}
                    onChange={e => onUpdate('escalate_after_minutes', Number(e.target.value))}
                    className="w-16" size="sm" min={0} />
                  <span className="text-2xs text-fg-muted">minutes past due</span>
                </div>
              </div>
              <ConfigField label="Escalate to">
                <Select value={config.escalation_type ?? 'manager'}
                  onChange={e => onUpdate('escalation_type', e.target.value)}>
                  <option value="manager">Assignee&apos;s manager</option>
                  <option value="individual">Specific user</option>
                  <option value="team">Team</option>
                </Select>
              </ConfigField>
              {config.escalation_type === 'individual' && (
                <AutocompleteSelect
                  value={config.escalation_user_id ?? ''}
                  placeholder="Select user..."
                  options={(users ?? []).map((u: any) => ({ value: u.id, label: u.display_name, hint: u.email ?? undefined }))}
                  onChange={(value) => onUpdate('escalation_user_id', value)}
                />
              )}
              {config.escalation_type === 'team' && (
                <AutocompleteSelect
                  value={config.escalation_team_id ?? ''}
                  placeholder="Select team..."
                  options={(teams ?? []).map((t: any) => ({ value: t.id, label: t.name, hint: t.origin_label ?? undefined }))}
                  onChange={(value) => onUpdate('escalation_team_id', value)}
                />
              )}
            </div>
          )}
        </div>
      </ConfigSection>

      {/* ─── Advanced: redirect / invite ─── */}
      <ConfigSection id="advanced" scope={scope} title="Advanced" icon={<SlidersHorizontal />} defaultOpen={false}
        summary={joinSummary(config.allow_redirect ? joinSummary(config.redirect_assignment_mode === 'many' ? 'Can redirect to many people' : 'Can redirect to 1 person', config.allow_invite_on_redirect ? 'invite by email' : '') : 'No redirect', config.allow_delegate === false ? 'no delegation' : '')}>
        <div className="space-y-3" role="group" aria-label="Task routing">
          <label className="flex cursor-pointer items-start gap-2">
            <Checkbox
              checked={config.allow_delegate !== false}
              onChange={e => onUpdate('allow_delegate', e.target.checked ? undefined : false)}
              className="mt-0.5"
              data-allow-delegate
            />
            <span>
              <span className="block text-xs font-medium text-fg">Follow the assignee's out of office / delegation</span>
              <span className="block text-2xs text-fg-muted">When the assignee is away and has delegated their tasks, the task goes to their delegate (never to the person who started the run). Turn off for steps only this person may do.</span>
            </span>
          </label>

          <label className="flex cursor-pointer items-start gap-2">
            <Checkbox
              checked={!!config.allow_redirect}
              onChange={e => {
                const checked = e.target.checked
                onBatchUpdate({
                  allow_redirect: checked,
                  allow_invite_on_redirect: checked ? !!config.allow_invite_on_redirect : false,
                })
              }}
              className="mt-0.5"
            />
            <span>
              <span className="block text-xs font-medium text-fg">Assignee can redirect the task</span>
              <span className="block text-2xs text-fg-muted">They can send it on to someone else.</span>
            </span>
          </label>

          {config.allow_redirect && (
            <div className="ml-6 space-y-3">
              <ConfigField label="Redirect to"
                hint={config.redirect_assignment_mode === 'many' ? 'Makes a collaborative task for several people.' : 'Moves the task to one person.'}>
                <Select
                  value={config.redirect_assignment_mode ?? 'single'}
                  onChange={e => onUpdate('redirect_assignment_mode', e.target.value)}
                >
                  <option value="single">1 person</option>
                  <option value="many">Many people</option>
                </Select>
              </ConfigField>

              {config.redirect_assignment_mode === 'many' && (
                <ConfigField label="Recipient limit">
                  <Select
                    value={config.redirect_recipient_limit_mode ?? 'unlimited'}
                    onChange={e => onUpdate('redirect_recipient_limit_mode', e.target.value)}
                  >
                    <option value="unlimited">Unlimited</option>
                    <option value="capped">Up to a number</option>
                  </Select>
                </ConfigField>
              )}

              {config.redirect_assignment_mode === 'many' && (config.redirect_recipient_limit_mode ?? 'unlimited') === 'capped' && (
                <ConfigField label="Maximum people">
                  <Input
                    type="number"
                    min={1}
                    value={config.redirect_recipient_limit ?? 2}
                    onChange={e => onUpdate('redirect_recipient_limit', Math.max(1, Number(e.target.value) || 1))}
                  />
                </ConfigField>
              )}

              <label className="flex cursor-pointer items-start gap-2">
                <Checkbox
                  checked={!!config.allow_invite_on_redirect}
                  onChange={e => onUpdate('allow_invite_on_redirect', e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  <span className="block text-xs font-medium text-fg">Allow invite by email</span>
                  <span className="block text-2xs text-fg-muted">Someone outside the workspace gets an invitation.</span>
                </span>
              </label>

              {config.allow_invite_on_redirect && (
                <ConfigField label="Invite role">
                  <Select
                    value={config.redirect_invite_role ?? 'viewer'}
                    onChange={e => onUpdate('redirect_invite_role', e.target.value)}
                  >
                    <option value="viewer">Viewer</option>
                    <option value="member">Member</option>
                    <option value="manager">Manager</option>
                    <option value="admin">Admin</option>
                    <option value="owner">Owner</option>
                  </Select>
                </ConfigField>
              )}
            </div>
          )}
        </div>
      </ConfigSection>
    </div>
  )
}
