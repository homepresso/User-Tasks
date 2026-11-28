'use client'

import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import { serverRead } from '@/lib/server-read'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { InlineNotice } from '@/components/ui/inline-notice'
import { estimateInput, effectiveAssigneeTargets } from '@/lib/tasks/multi-assignee'
import {
  DEFAULT_RULE_OPTIONS, RULE_PRESETS, RULE_PRESET_HELP, RULE_PRESET_LABELS, describeQualifier, describeTaskRules, normaliseTaskRules,
  presetTaskRules, taskRulesProblems,
  type Qualifier, type RuleCondition, type RuleDecision, type RuleGroup, type RulePreset, type RuleStage, type TaskRules, type ThresholdCondition,
} from '@/lib/tasks/task-rules'

/* eslint-disable @typescript-eslint/no-explicit-any -- option rows */

/**
 * The User Task step's task rules (lib/tasks/task-rules.ts): presets (Any
 * one, All, Majority, N of M, Consensus, N from a group), then the advanced
 * builder — groups of qualified responders, ordered decisions with nested
 * AND / OR conditions, optional stages and every edge-case setting — with a
 * live summary sentence and validation / capacity warnings ("Only 3 people
 * match Directors; the rule needs 5").
 */
export function TaskRulesBuilder({ config, users, teams, roles, onUpdate }: {
  config: Record<string, any>
  users: Array<{ id: string; display_name?: string | null; email?: string | null }>
  teams: Array<{ id: string; name?: string | null }>
  roles: Array<{ id: string; name?: string | null; slug?: string | null }>
  onUpdate: (key: string, value: unknown) => void
}) {
  const outcomes = useMemo(() => ((config.outcomes ?? []) as string[]).map(String).filter(Boolean), [config.outcomes])
  const rules = useMemo(() => normaliseTaskRules(config.task_rules), [config.task_rules])
  const [preset, setPreset] = useState<RulePreset>('n_of_m')
  const [n, setN] = useState(2)
  const [approve, setApprove] = useState('')
  const [reject, setReject] = useState('')
  const [groupQualifier, setGroupQualifier] = useState<Qualifier | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const write = (next: TaskRules | null) => onUpdate('task_rules', next)

  // Capacity: people per group among the fixed assignees (debounced server count).
  const { fixed } = estimateInput(effectiveAssigneeTargets(config))
  const key = JSON.stringify({ fixed, groups: rules?.groups.map((g) => ({ id: g.id, any_of: g.any_of })) ?? [] })
  const [debounced, setDebounced] = useState(key)
  useEffect(() => { const t = setTimeout(() => setDebounced(key), 500); return () => clearTimeout(t) }, [key])
  const { data: estimate } = useQuery({
    queryKey: ['task-rule-estimate', debounced],
    queryFn: async () => {
      const parsed = JSON.parse(debounced)
      return ((await serverRead('automations.taskRuleEstimate', { targets: parsed.fixed, groups: parsed.groups })).data ?? null) as { people: number; groups: Record<string, number | null> } | null
    },
    enabled: fixed.length > 0 && !!rules,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })
  const groupSizes = estimate ? Object.fromEntries(Object.entries(estimate.groups).filter(([, v]) => typeof v === 'number')) as Record<string, number> : undefined
  const problems = rules ? taskRulesProblems(rules, outcomes, { groupSizes, assignees: estimate?.people ?? null }) : []

  const applyPreset = () => {
    write(presetTaskRules(preset, {
      outcomes, approve: approve || undefined, reject: reject || undefined, n,
      group: preset === 'n_of_group' && groupQualifier ? { label: describeQualifier(groupQualifier).replace(/ \((role|team)\)$/, ''), any_of: [groupQualifier] } : undefined,
    }))
  }

  if (!rules) {
    return (
      <div className="space-y-2 rounded-lg border border-border p-2.5" data-task-rules-off>
        <p className="text-xs text-fg-muted">Task rules decide when the task is done and with which outcome: counts, majorities, qualified approvers (e.g. 2 directors or VPs), vetoes, approval levels, deadlines.</p>
        <PresetPicker {...{ preset, setPreset, n, setN, approve, setApprove, reject, setReject, outcomes, groupQualifier, setGroupQualifier, users, teams, roles }} />
        <Button size="sm" variant="secondary" onClick={applyPreset} leadingIcon={<Plus />} data-task-rules-apply>Use task rules</Button>
      </div>
    )
  }

  const setRules = (patch: Partial<TaskRules>) => write({ ...rules, ...patch })
  const setOptions = (patch: Partial<TaskRules['options']>) => setRules({ options: { ...rules.options, ...patch } })
  const groups = rules.groups

  return (
    <div className="space-y-3 rounded-lg border border-border p-2.5" data-task-rules>
      <p className="rounded-md bg-subtle p-2 text-xs text-fg" data-task-rules-summary>{describeTaskRules(rules) || 'No decisions yet.'}</p>
      {problems.length > 0 && (
        <InlineNotice tone={problems.some((p) => p.level === 'error') ? 'danger' : 'warning'} title="Check the rule">
          <ul className="list-disc pl-4 text-xs" data-task-rules-problems>{problems.map((p, i) => <li key={i}>{p.message}</li>)}</ul>
        </InlineNotice>
      )}

      <details>
        <summary className="cursor-pointer text-xs font-medium text-fg-muted">Start again from a preset</summary>
        <div className="mt-2 space-y-2">
          <PresetPicker {...{ preset, setPreset, n, setN, approve, setApprove, reject, setReject, outcomes, groupQualifier, setGroupQualifier, users, teams, roles }} />
          <div className="flex gap-1.5">
            <Button size="sm" variant="secondary" onClick={applyPreset}>Replace with preset</Button>
            <Button size="sm" variant="ghost" onClick={() => write(null)}>Remove task rules</Button>
          </div>
        </div>
      </details>

      <button type="button" className="text-2xs text-primary-text underline" onClick={() => setAdvanced((v) => !v)} data-task-rules-advanced>
        {advanced ? 'Hide the advanced builder' : 'Advanced builder: groups, decisions, stages, edge cases'}
      </button>

      {advanced && (
        <div className="space-y-3">
          {/* Groups */}
          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-fg-muted">Groups of qualified responders <span className="font-normal">(picked among the assignees)</span></h4>
            {groups.map((g, gi) => (
              <GroupEditor key={g.id} group={g} users={users} teams={teams} roles={roles} size={estimate?.groups[g.id]}
                onChange={(next) => setRules({ groups: groups.map((x, i) => (i === gi ? next : x)) })}
                onRemove={() => setRules({ groups: groups.filter((_, i) => i !== gi) })} />
            ))}
            <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => setRules({ groups: [...groups, { id: uniqueId('g', groups.map((x) => x.id)), label: `Group ${groups.length + 1}`, any_of: [] }] })}>Add group</Button>
          </section>

          {/* Decisions */}
          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-fg-muted">Decisions <span className="font-normal">(the first that holds decides; put vetoes first)</span></h4>
            {rules.decisions.map((d, di) => (
              <div key={d.id} className="space-y-1.5 rounded-md border border-border p-2" data-task-rule-decision={d.id}>
                <div className="flex items-center gap-1.5">
                  <span className="text-2xs text-fg-muted">{di + 1}.</span>
                  <Select size="sm" value={d.outcome} onChange={(e) => setRules({ decisions: replaceAt(rules.decisions, di, { ...d, outcome: e.target.value }) })} aria-label="Outcome">
                    {outcomes.map((o) => <option key={o} value={o}>{o}</option>)}
                    <option value="$met">The outcome that met it</option>
                    <option value="$leading">The most chosen outcome</option>
                  </Select>
                  <span className="text-2xs text-fg-muted">when</span>
                  <div className="ml-auto flex">
                    <IconButton size="sm" label="Move up" icon={<ArrowUp />} disabled={di === 0} onClick={() => setRules({ decisions: move(rules.decisions, di, -1) })} />
                    <IconButton size="sm" label="Move down" icon={<ArrowDown />} disabled={di === rules.decisions.length - 1} onClick={() => setRules({ decisions: move(rules.decisions, di, 1) })} />
                    <IconButton size="sm" label="Remove decision" icon={<X />} onClick={() => setRules({ decisions: rules.decisions.filter((_, i) => i !== di) })} />
                  </div>
                </div>
                <ConditionEditor condition={d.when} outcomes={outcomes} groups={groups} onChange={(when) => setRules({ decisions: replaceAt(rules.decisions, di, { ...d, when }) })} />
              </div>
            ))}
            <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => setRules({ decisions: [...rules.decisions, newDecision(rules.decisions, outcomes)] })}>Add decision</Button>
          </section>

          {/* Stages */}
          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-fg-muted">Approval levels (optional, in order)</h4>
            {(rules.stages ?? []).map((s, si) => (
              <StageEditor key={s.id} stage={s} index={si} groups={groups} outcomes={outcomes}
                onChange={(next) => setRules({ stages: replaceAt(rules.stages ?? [], si, next) })}
                onRemove={() => { const stages = (rules.stages ?? []).filter((_, i) => i !== si); setRules({ stages: stages.length ? stages : undefined, ...(stages.length ? {} : { stages_outcome: undefined }) }) }} />
            ))}
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => setRules({ stages: [...(rules.stages ?? []), { id: uniqueId('s', (rules.stages ?? []).map((x) => x.id)), label: `Level ${(rules.stages ?? []).length + 1}`, groups: [], pass: { type: 'threshold', outcome: outcomes[0] ?? 'Approved', count: 1 } }], stages_outcome: rules.stages_outcome ?? outcomes[0] })}>Add level</Button>
              {(rules.stages ?? []).length > 0 && (
                <>
                  <span className="text-2xs text-fg-muted">When the last level passes:</span>
                  <Select size="sm" value={rules.stages_outcome ?? ''} onChange={(e) => setRules({ stages_outcome: e.target.value })} aria-label="Outcome when the last level passes">
                    {outcomes.map((o) => <option key={o} value={o}>{o}</option>)}
                  </Select>
                </>
              )}
            </div>
          </section>

          {/* Edge cases */}
          <section className="grid grid-cols-1 gap-1.5" data-task-rules-options>
            <h4 className="text-xs font-medium text-fg-muted">Edge cases</h4>
            <Opt label="Decide">
              <Select size="sm" value={rules.options.decide} onChange={(e) => setOptions({ decide: e.target.value as any })}>
                <option value="when_met">As soon as a decision holds</option>
                <option value="when_certain">Only once the outcome can no longer change</option>
                <option value="when_all_responded">Once everyone has responded</option>
              </Select>
            </Opt>
            <Opt label="Cannot be met any more">
              <Select size="sm" value={rules.options.on_impossible.action === 'outcome' ? `o:${rules.options.on_impossible.outcome ?? ''}` : 'wait'}
                onChange={(e) => setOptions({ on_impossible: { ...rules.options.on_impossible, ...(e.target.value === 'wait' ? { action: 'wait', outcome: undefined } : { action: 'outcome', outcome: e.target.value.slice(2) }) } })}>
                <option value="wait">Keep waiting</option>
                {outcomes.map((o) => <option key={o} value={`o:${o}`}>Decide {o}</option>)}
              </Select>
              <Select size="sm" value={rules.options.on_impossible.at_start} onChange={(e) => setOptions({ on_impossible: { ...rules.options.on_impossible, at_start: e.target.value as any } })} aria-label="When already impossible at the start">
                <option value="warn">At the start: warn in the run log</option>
                <option value="fail_step">At the start: fail the step</option>
              </Select>
            </Opt>
            <Opt label="Ties">
              <Select size="sm" value={rules.options.on_tie.action === 'outcome' ? `o:${rules.options.on_tie.outcome ?? ''}` : rules.options.on_tie.action}
                onChange={(e) => setOptions({ on_tie: e.target.value.startsWith('o:') ? { action: 'outcome', outcome: e.target.value.slice(2) } : { action: e.target.value as any } })}>
                <option value="outcome_order">The outcome listed first</option>
                <option value="latest">The latest responder's outcome</option>
                <option value="wait">Keep waiting</option>
                {outcomes.map((o) => <option key={o} value={`o:${o}`}>Always {o}</option>)}
              </Select>
            </Opt>
            <Opt label="No-opinion outcomes">
              <div className="flex flex-wrap gap-1">
                {outcomes.map((o) => (
                  <label key={o} className="flex items-center gap-1 text-2xs">
                    <input type="checkbox" checked={rules.options.abstain_outcomes.includes(o)}
                      onChange={(e) => setOptions({ abstain_outcomes: e.target.checked ? [...rules.options.abstain_outcomes, o] : rules.options.abstain_outcomes.filter((x) => x !== o) })} />{o}
                  </label>
                ))}
              </div>
            </Opt>
            <Opt label="Changing a response">
              <Select size="sm" value={rules.options.allow_change ? 'yes' : 'no'} onChange={(e) => setOptions({ allow_change: e.target.value === 'yes' })}>
                <option value="yes">Allowed until decided</option>
                <option value="no">Not allowed</option>
              </Select>
            </Opt>
            <Opt label="Someone in several groups">
              <Select size="sm" value={rules.options.overlap} onChange={(e) => setOptions({ overlap: e.target.value as any })}>
                <option value="each_group">Counts in each group</option>
                <option value="once">Counts towards one group only</option>
              </Select>
            </Opt>
            <Opt label="Self-approval (the starter / requester)">
              <Select size="sm" value={rules.options.self_approval} onChange={(e) => setOptions({ self_approval: e.target.value as any })}>
                <option value="allow">Allowed</option>
                <option value="not_counted">Their response does not count</option>
                <option value="blocked">They cannot respond</option>
              </Select>
              {rules.options.self_approval !== 'allow' && (
                <Input size="sm" value={rules.options.requester ?? ''} placeholder="Requester, e.g. {{form.requester_email}} (optional)" onChange={(e) => setOptions({ requester: e.target.value || undefined })} />
              )}
            </Opt>
            <Opt label="Redirected people">
              <Select size="sm" value={rules.options.redirects} onChange={(e) => setOptions({ redirects: e.target.value as any })}>
                <option value="inherit">Take over the original person's groups</option>
                <option value="own">Count as themselves</option>
              </Select>
            </Opt>
            <Opt label="People added later">
              <Select size="sm" value={rules.options.late_joiners} onChange={(e) => setOptions({ late_joiners: e.target.value as any })}>
                <option value="count">Count by their own groups</option>
                <option value="ignore">Do not count</option>
              </Select>
            </Opt>
            <Opt label="People who leave">
              <Select size="sm" value={rules.options.departed} onChange={(e) => setOptions({ departed: e.target.value as any })}>
                <option value="keep_votes">Their response keeps counting</option>
                <option value="drop_votes">Their response is dropped</option>
              </Select>
            </Opt>
            <Opt label="At the due date">
              <Select size="sm" value={rules.options.deadline.action} onChange={(e) => setOptions({ deadline: { ...rules.options.deadline, action: e.target.value as any } })}>
                <option value="none">Nothing</option>
                <option value="outcome">Decide a fallback outcome</option>
                <option value="best_effort">Decide on the responses so far</option>
                <option value="escalate">Escalate</option>
              </Select>
              {(rules.options.deadline.action === 'outcome' || rules.options.deadline.action === 'best_effort') && (
                <Select size="sm" value={rules.options.deadline.outcome ?? ''} onChange={(e) => setOptions({ deadline: { ...rules.options.deadline, outcome: e.target.value || undefined } })} aria-label="Fallback outcome">
                  {rules.options.deadline.action === 'best_effort' && <option value="">No fallback (keep waiting)</option>}
                  {outcomes.map((o) => <option key={o} value={o}>{o}</option>)}
                </Select>
              )}
              {rules.options.deadline.action === 'escalate' && (
                <>
                  <QualifierList value={rules.options.deadline.escalate_to ?? []} users={users} teams={teams} roles={roles} onChange={(escalate_to) => setOptions({ deadline: { ...rules.options.deadline, escalate_to } })} />
                  <label className="flex items-center gap-1 text-2xs"><input type="checkbox" checked={rules.options.deadline.escalation_decides !== false} onChange={(e) => setOptions({ deadline: { ...rules.options.deadline, escalation_decides: e.target.checked ? undefined : false } })} />Their first response decides</label>
                </>
              )}
            </Opt>
            <button type="button" className="justify-self-start text-2xs text-fg-muted underline" onClick={() => setRules({ options: { ...DEFAULT_RULE_OPTIONS } })}>Reset the edge-case settings</button>
          </section>
        </div>
      )}
    </div>
  )
}

function Opt({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[9rem_1fr] items-start gap-1.5">
      <span className="pt-1 text-2xs text-fg-muted">{label}</span>
      <div className="space-y-1">{children}</div>
    </div>
  )
}

function PresetPicker(p: {
  preset: RulePreset; setPreset: (v: RulePreset) => void; n: number; setN: (v: number) => void
  approve: string; setApprove: (v: string) => void; reject: string; setReject: (v: string) => void; outcomes: string[]
  groupQualifier: Qualifier | null; setGroupQualifier: (q: Qualifier | null) => void
  users: any[]; teams: any[]; roles: any[]
}) {
  return (
    <div className="space-y-1.5" data-task-rules-presets>
      <div className="flex flex-wrap gap-1">
        {RULE_PRESETS.map((x) => (
          <button key={x} type="button" onClick={() => p.setPreset(x)} data-preset={x}
            className={`rounded-full border px-2 py-0.5 text-2xs ${p.preset === x ? 'border-primary bg-primary/10 text-fg' : 'border-border text-fg-muted'}`}>
            {RULE_PRESET_LABELS[x]}
          </button>
        ))}
      </div>
      <p className="text-2xs text-fg-muted">{RULE_PRESET_HELP[p.preset]}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        {(p.preset === 'n_of_m' || p.preset === 'n_of_group') && (
          <Input size="sm" type="number" min={1} className="w-16" value={p.n} onChange={(e) => p.setN(Math.max(1, Number(e.target.value) || 1))} aria-label="How many" />
        )}
        {p.preset !== 'any_one' && p.preset !== 'consensus' && p.outcomes.length > 1 && (
          <>
            <Select size="sm" value={p.approve} onChange={(e) => p.setApprove(e.target.value)} aria-label="Approve outcome">
              <option value="">Approve: {p.outcomes[0]}</option>
              {p.outcomes.map((o) => <option key={o} value={o}>Approve: {o}</option>)}
            </Select>
            <Select size="sm" value={p.reject} onChange={(e) => p.setReject(e.target.value)} aria-label="Reject outcome">
              <option value="">Reject: {p.outcomes[1]}</option>
              {p.outcomes.map((o) => <option key={o} value={o}>Reject: {o}</option>)}
            </Select>
          </>
        )}
      </div>
      {p.preset === 'n_of_group' && (
        <QualifierList value={p.groupQualifier ? [p.groupQualifier] : []} users={p.users} teams={p.teams} roles={p.roles} single onChange={(list) => p.setGroupQualifier(list[0] ?? null)} />
      )}
    </div>
  )
}

function GroupEditor({ group, users, teams, roles, size, onChange, onRemove }: { group: RuleGroup; users: any[]; teams: any[]; roles: any[]; size: number | null | undefined; onChange: (g: RuleGroup) => void; onRemove: () => void }) {
  return (
    <div className="space-y-1 rounded-md border border-border p-2" data-task-rule-group={group.id}>
      <div className="flex items-center gap-1.5">
        <Input size="sm" value={group.label} onChange={(e) => onChange({ ...group, label: e.target.value })} aria-label="Group name" className="flex-1" />
        <Input size="sm" type="number" min={0.1} step={0.5} className="w-16" value={group.weight ?? 1} onChange={(e) => { const w = Number(e.target.value); onChange({ ...group, weight: w > 0 && w !== 1 ? w : undefined }) }} aria-label="Vote weight" title="Vote weight" />
        <IconButton size="sm" label="Remove group" icon={<X />} onClick={onRemove} />
      </div>
      <QualifierList value={group.any_of} users={users} teams={teams} roles={roles} onChange={(any_of) => onChange({ ...group, any_of })} />
      {size !== undefined && <p className="text-2xs text-fg-muted">{size === null ? 'Known when the task is created' : `${size} of the assignees match`}</p>}
    </div>
  )
}

const QUALIFIER_CHOICES: Array<{ value: string; label: string }> = [
  { value: 'role', label: 'Role' }, { value: 'team', label: 'Team' }, { value: 'user', label: 'Person' }, { value: 'job_title', label: 'Job title' },
  { value: 'starter_manager', label: "Starter's manager" }, { value: 'people_manager', label: 'People managers' },
  { value: 'directory_group', label: 'Directory group id' }, { value: 'variable', label: 'People from a variable' },
]

function QualifierList({ value, users, teams, roles, onChange, single }: { value: Qualifier[]; users: any[]; teams: any[]; roles: any[]; onChange: (v: Qualifier[]) => void; single?: boolean }) {
  const [type, setType] = useState('role')
  const [ref, setRef] = useState('')
  const [level, setLevel] = useState(1)
  const add = () => {
    let q: Qualifier | null = null
    if (type === 'role') { const r = roles.find((x) => x.id === ref); if (r) q = { type: 'role', id: r.id, name: r.name ?? r.slug ?? undefined } }
    else if (type === 'team') { const t = teams.find((x) => x.id === ref); if (t) q = { type: 'team', id: t.id, name: t.name ?? undefined } }
    else if (type === 'user') { const u = users.find((x) => x.id === ref); if (u) q = { type: 'user', id: u.id, name: u.display_name ?? u.email ?? undefined } }
    else if (type === 'job_title' && ref.trim()) q = { type: 'job_title', value: ref.trim() }
    else if (type === 'starter_manager') q = { type: 'starter_manager', ...(level > 1 ? { level } : {}) }
    else if (type === 'people_manager') q = { type: 'people_manager' }
    else if (type === 'directory_group' && ref.trim()) q = { type: 'directory_group', id: ref.trim() }
    else if (type === 'variable' && ref.trim()) q = { type: 'variable', value: ref.trim() }
    if (!q) return
    onChange(single ? [q] : [...value, q])
    setRef('')
  }
  const options = type === 'role' ? roles.map((r) => ({ id: r.id, label: r.name ?? r.slug })) : type === 'team' ? teams.map((t) => ({ id: t.id, label: t.name })) : type === 'user' ? users.map((u) => ({ id: u.id, label: u.display_name ?? u.email })) : null
  return (
    <div className="space-y-1">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {value.map((q, i) => (
            <span key={i} className="inline-flex items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5 text-2xs">
              {describeQualifier(q)}
              {q.type === 'job_title' && (
                <button type="button" className="text-fg-muted underline" onClick={() => onChange(replaceAt(value, i, { ...q, match: q.match === 'contains' ? undefined : 'contains' } as Qualifier))}>{q.match === 'contains' ? 'contains' : 'equals'}</button>
              )}
              {q.type === 'team' && (
                <button type="button" className="text-fg-muted underline" onClick={() => onChange(replaceAt(value, i, { ...q, include_subteams: q.include_subteams ? undefined : true } as Qualifier))}>{q.include_subteams ? 'with sub-teams' : 'team only'}</button>
              )}
              <button type="button" aria-label="Remove" className="text-fg-muted hover:text-fg" onClick={() => onChange(value.filter((_, j) => j !== i))}><X size={10} /></button>
            </span>
          ))}
        </div>
      )}
      <div className="flex items-center gap-1">
        <Select size="sm" value={type} onChange={(e) => { setType(e.target.value); setRef('') }} aria-label="Qualifier type">
          {QUALIFIER_CHOICES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </Select>
        {options ? (
          <Select size="sm" value={ref} onChange={(e) => setRef(e.target.value)} aria-label="Choose" className="min-w-0 flex-1">
            <option value="">Choose…</option>
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </Select>
        ) : type === 'starter_manager' ? (
          <Select size="sm" value={String(level)} onChange={(e) => setLevel(Number(e.target.value))} aria-label="Level" className="flex-1">
            {[1, 2, 3, 4, 5].map((l) => <option key={l} value={l}>{l === 1 ? 'Direct manager' : `Level ${l} up`}</option>)}
          </Select>
        ) : type === 'people_manager' ? <span className="flex-1 text-2xs text-fg-muted">Anyone with a direct report</span> : (
          <Input size="sm" value={ref} onChange={(e) => setRef(e.target.value)} className="flex-1" placeholder={type === 'job_title' ? 'Director' : type === 'variable' ? '{{form.approvers}}' : 'Group object id'} />
        )}
        <IconButton size="sm" label="Add" icon={<Plus />} onClick={add} />
      </div>
    </div>
  )
}

type Amount = 'count' | 'percent' | 'majority' | 'two_thirds' | 'three_quarters' | 'all'
const amountOf = (c: ThresholdCondition): Amount => (c.fraction ? c.fraction : c.percent !== undefined ? 'percent' : 'count')

function ConditionEditor({ condition, outcomes, groups, onChange, depth = 0 }: { condition: RuleCondition; outcomes: string[]; groups: RuleGroup[]; onChange: (c: RuleCondition) => void; depth?: number }) {
  const kind = condition.type
  const switchKind = (k: string) => {
    if (k === 'threshold') onChange({ type: 'threshold', outcome: outcomes[0] ?? 'Approved', count: 1 })
    else if (k === 'and' || k === 'or') {
      const inner = condition.type === 'and' || condition.type === 'or' ? (condition.type === 'and' ? condition.all : condition.any) : [condition]
      onChange(k === 'and' ? { type: 'and', all: inner } : { type: 'or', any: inner })
    } else if (k === 'plurality') onChange({ type: 'plurality', quorum: 'all' })
    else if (k === 'all_responded') onChange({ type: 'all_responded' })
  }
  return (
    <div className={`space-y-1 ${depth ? 'border-l-2 border-border pl-2' : ''}`}>
      <div className="flex flex-wrap items-center gap-1">
        <Select size="sm" value={kind} onChange={(e) => switchKind(e.target.value)} aria-label="Condition type">
          <option value="threshold">A threshold</option>
          <option value="and">All of (AND)</option>
          <option value="or">Any of (OR)</option>
          <option value="plurality">The most chosen outcome</option>
          <option value="all_responded">Everyone has responded</option>
          {kind === 'expression' && <option value="expression">Custom expression (old rule)</option>}
        </Select>
        {condition.type === 'threshold' && <ThresholdFields c={condition} outcomes={outcomes} groups={groups} onChange={onChange} />}
        {(condition.type === 'plurality' || condition.type === 'all_responded') && (
          <Select size="sm" value={condition.group ?? ''} onChange={(e) => onChange({ ...condition, group: e.target.value || undefined } as RuleCondition)} aria-label="Among">
            <option value="">among everyone</option>
            {groups.map((g) => <option key={g.id} value={g.id}>in {g.label}</option>)}
          </Select>
        )}
        {condition.type === 'plurality' && (
          <label className="flex items-center gap-1 text-2xs"><input type="checkbox" checked={!!condition.strict} onChange={(e) => onChange({ ...condition, strict: e.target.checked || undefined })} />clear leader</label>
        )}
      </div>
      {(condition.type === 'and' || condition.type === 'or') && (
        <div className="space-y-1">
          {(condition.type === 'and' ? condition.all : condition.any).map((child, i, list) => (
            <div key={i} className="flex items-start gap-1">
              <div className="min-w-0 flex-1">
                <ConditionEditor depth={depth + 1} condition={child} outcomes={outcomes} groups={groups}
                  onChange={(next) => onChange(condition.type === 'and' ? { type: 'and', all: replaceAt(list, i, next) } : { type: 'or', any: replaceAt(list, i, next) })} />
              </div>
              <IconButton size="sm" label="Remove condition" icon={<X />} onClick={() => { const rest = list.filter((_, j) => j !== i); onChange(condition.type === 'and' ? { type: 'and', all: rest } : { type: 'or', any: rest }) }} />
            </div>
          ))}
          {depth < 4 && (
            <button type="button" className="text-2xs text-primary-text underline"
              onClick={() => { const list = condition.type === 'and' ? condition.all : condition.any; const add: RuleCondition = { type: 'threshold', outcome: outcomes[0] ?? 'Approved', count: 1 }; onChange(condition.type === 'and' ? { type: 'and', all: [...list, add] } : { type: 'or', any: [...list, add] }) }}>
              + condition
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function ThresholdFields({ c, outcomes, groups, onChange }: { c: ThresholdCondition; outcomes: string[]; groups: RuleGroup[]; onChange: (c: RuleCondition) => void }) {
  const amount = amountOf(c)
  const setAmount = (a: Amount) => {
    const base = { type: 'threshold' as const, outcome: c.outcome, ...(c.group ? { group: c.group } : {}), ...(c.of ? { of: c.of } : {}), ...(c.weighted ? { weighted: true } : {}), ...(c.quorum ? { quorum: c.quorum } : {}) }
    onChange(a === 'count' ? { ...base, count: c.count ?? 1 } : a === 'percent' ? { ...base, percent: c.percent ?? 60 } : { ...base, fraction: a })
  }
  return (
    <>
      <Select size="sm" value={amount} onChange={(e) => setAmount(e.target.value as Amount)} aria-label="How many">
        <option value="count">at least</option>
        <option value="percent">a percentage</option>
        <option value="majority">a majority</option>
        <option value="two_thirds">two thirds</option>
        <option value="three_quarters">three quarters</option>
        <option value="all">everyone</option>
      </Select>
      {amount === 'count' && <Input size="sm" type="number" min={1} className="w-14" value={c.count ?? 1} onChange={(e) => onChange({ ...c, count: Math.max(1, Math.floor(Number(e.target.value) || 1)) })} aria-label="Count" />}
      {amount === 'percent' && <Input size="sm" type="number" min={1} max={100} className="w-16" value={c.percent ?? 60} onChange={(e) => onChange({ ...c, percent: Math.min(100, Math.max(1, Number(e.target.value) || 1)) })} aria-label="Percent" />}
      <Select size="sm" value={c.group ?? ''} onChange={(e) => onChange({ ...c, group: e.target.value || undefined })} aria-label="Of">
        <option value="">of everyone</option>
        {groups.map((g) => <option key={g.id} value={g.id}>of {g.label}</option>)}
      </Select>
      {amount !== 'count' && (
        <Select size="sm" value={c.of ?? 'eligible'} onChange={(e) => onChange({ ...c, of: e.target.value === 'votes' ? 'votes' : undefined })} aria-label="Base">
          <option value="eligible">(of the people)</option>
          <option value="votes">(of the votes cast)</option>
        </Select>
      )}
      <span className="text-2xs text-fg-muted">choose</span>
      <Select size="sm" value={c.outcome} onChange={(e) => onChange({ ...c, outcome: e.target.value })} aria-label="Outcome">
        {outcomes.map((o) => <option key={o} value={o}>{o}</option>)}
        <option value="*">the same outcome</option>
      </Select>
      {c.of === 'votes' && <Input size="sm" type="number" min={0} className="w-16" value={c.quorum ?? ''} placeholder="quorum" onChange={(e) => onChange({ ...c, quorum: Number(e.target.value) > 0 ? Math.floor(Number(e.target.value)) : undefined })} aria-label="Quorum" />}
      {groups.some((g) => g.weight && g.weight !== 1) && (
        <label className="flex items-center gap-1 text-2xs"><input type="checkbox" checked={!!c.weighted} onChange={(e) => onChange({ ...c, weighted: e.target.checked || undefined })} />weighted</label>
      )}
    </>
  )
}

function StageEditor({ stage, index, groups, outcomes, onChange, onRemove }: { stage: RuleStage; index: number; groups: RuleGroup[]; outcomes: string[]; onChange: (s: RuleStage) => void; onRemove: () => void }) {
  return (
    <div className="space-y-1 rounded-md border border-border p-2" data-task-rule-stage={stage.id}>
      <div className="flex items-center gap-1.5">
        <span className="text-2xs text-fg-muted">{index + 1}.</span>
        <Input size="sm" value={stage.label} onChange={(e) => onChange({ ...stage, label: e.target.value })} aria-label="Level name" className="flex-1" />
        <IconButton size="sm" label="Remove level" icon={<X />} onClick={onRemove} />
      </div>
      <div className="flex flex-wrap items-center gap-1 text-2xs">
        <span className="text-fg-muted">People in:</span>
        {groups.length === 0 && <span className="text-fg-muted">everyone (add groups to split levels)</span>}
        {groups.map((g) => (
          <label key={g.id} className="flex items-center gap-1">
            <input type="checkbox" checked={stage.groups.includes(g.id)} onChange={(e) => onChange({ ...stage, groups: e.target.checked ? [...stage.groups, g.id] : stage.groups.filter((x) => x !== g.id) })} />{g.label}
          </label>
        ))}
      </div>
      <span className="text-2xs text-fg-muted">Passes when</span>
      <ConditionEditor condition={stage.pass} outcomes={outcomes} groups={groups} onChange={(pass) => onChange({ ...stage, pass })} />
    </div>
  )
}

function replaceAt<T>(list: T[], index: number, value: T): T[] {
  return list.map((x, i) => (i === index ? value : x))
}
function move<T>(list: T[], index: number, delta: number): T[] {
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(index + delta, 0, item)
  return next
}
function uniqueId(prefix: string, taken: string[]): string {
  for (let i = taken.length + 1; ; i++) if (!taken.includes(`${prefix}${i}`)) return `${prefix}${i}`
}
function newDecision(existing: RuleDecision[], outcomes: string[]): RuleDecision {
  const outcome = outcomes[0] ?? 'Approved'
  return { id: uniqueId('d', existing.map((d) => d.id)), outcome, when: { type: 'threshold', outcome, count: 1 } }
}
