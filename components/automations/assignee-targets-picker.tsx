'use client'

import { useEffect, useId, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus, Variable, Network, X } from 'lucide-react'
import { serverRead } from '@/lib/server-read'
import { Button } from '@/components/ui/button'
import { InlineNotice } from '@/components/ui/inline-notice'
import { SearchableMultiOptionPicker } from '@/components/ui/searchable-multi-option-picker'
import { VariableInput } from './variable-input'
import { EntraGroupPicker } from './aad-group-assignment'
import {
  ASSIGNEE_MODE_HELP, ASSIGNEE_MODE_LABELS, ASSIGNEE_MODES,
  assigneePickerOptions, assigneePreview, assigneesUpdate, assigneeTargetKey, effectiveAssigneeTargets,
  estimateInput, mayResolveToSeveral, normaliseAssigneeMode, pickerValuesOf, targetsFromPickerValues,
  type AssigneeTarget,
} from '@/lib/tasks/multi-assignee'
import type { DirectoryCapabilities } from '@/lib/tasks/aad-group-assignment'

/* eslint-disable @typescript-eslint/no-explicit-any -- option rows */

/**
 * User Task "Assign to" (lib/tasks/multi-assignee.ts): any number of people,
 * teams, roles and directory groups, plus Everyone in the workspace, All
 * teams, the starter's manager and people from a variable — chips in one
 * multi-select. With more than one possible person: the claim / everyone
 * choice and a preview line ("Goes to about 37 people"). Variables and
 * directory groups are chips in the same list, added from the links under
 * it. A legacy single-assignee config shows as chips and is written in
 * the new shape once edited.
 */
export function AssigneeTargetsPicker({ config, users, teams, roles, capabilities, extraVariables, onBatchUpdate }: {
  config: Record<string, any>
  users: Array<{ id: string; display_name?: string | null; email?: string | null }>
  teams: Array<{ id: string; name?: string | null }>
  roles: Array<{ id: string; name?: string | null; slug?: string | null }>
  capabilities: DirectoryCapabilities | null
  extraVariables: { name: string; group: string }[]
  onBatchUpdate: (updates: Record<string, any>) => void
}) {
  const targets = useMemo(() => effectiveAssigneeTargets(config), [config])
  const options = useMemo(() => assigneePickerOptions({ users, teams, roles }), [users, teams, roles])
  const [variable, setVariable] = useState('')
  // One "Add" control at a time: the picker, or a variable / directory group row opened from it.
  const [adding, setAdding] = useState<null | 'variable' | 'group'>(null)
  const radioName = useId()
  const mode = normaliseAssigneeMode(config.assignees_mode ?? (config.assignment_type === 'aad_group' ? config.aad_group_mode : undefined))
  const several = mayResolveToSeveral(targets)

  const write = (next: AssigneeTarget[], extra: Record<string, any> = {}) => onBatchUpdate({ ...assigneesUpdate(config, next), ...extra })
  const remove = (key: string) => write(targets.filter((t) => assigneeTargetKey(t) !== key))
  const addVariable = () => {
    const value = variable.trim()
    if (!value) return
    write([...targets, { type: 'variable', value }])
    setVariable('')
    setAdding(null)
  }

  // Preview: distinct active people the fixed targets reach (debounced server count).
  const { fixed, dynamic } = estimateInput(targets)
  const fixedKey = JSON.stringify(fixed)
  const [debouncedKey, setDebouncedKey] = useState(fixedKey)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedKey(fixedKey), 400)
    return () => clearTimeout(timer)
  }, [fixedKey])
  const { data: estimate } = useQuery({
    queryKey: ['assignee-estimate', debouncedKey],
    queryFn: async () => ((await serverRead('automations.assigneeEstimate', { targets: JSON.parse(debouncedKey) })).data as { count: number } | null)?.count ?? 0,
    enabled: fixed.length > 0,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })

  const extraTargets = targets.filter((t) => t.type === 'variable' || t.type === 'directory_group')
  const groupsAvailable = Boolean(capabilities?.entraGroups)
  const chips = extraTargets.map((t) => {
    const name = t.type === 'variable' ? t.value : `${t.name || t.id} (directory group)`
    return (
      <span key={assigneeTargetKey(t)} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5 text-2xs font-medium text-fg" data-assignee-extra-chip={t.type}>
        {t.type === 'variable' ? <Variable size={10} aria-hidden /> : <Network size={10} aria-hidden />}
        <span className="max-w-[180px] truncate font-mono">{name}</span>
        <button type="button" aria-label={`Remove ${name}`} className="rounded-full text-fg-muted hover:text-fg" onClick={() => remove(assigneeTargetKey(t))}><X size={10} aria-hidden /></button>
      </span>
    )
  })

  return (
    <div className="space-y-2" data-assignee-targets>
      <SearchableMultiOptionPicker
        options={options}
        values={pickerValuesOf(targets)}
        placeholder="Add people, teams, roles or everyone"
        searchPlaceholder="Search people, teams and roles"
        emptyLabel="No matches"
        ariaLabel="Assign to: add people, teams, roles or everyone"
        extraChips={chips}
        extraCount={extraTargets.length}
        onChange={(values) => write(targetsFromPickerValues(targets, values, options))}
      />

      {adding === 'variable' ? (
        <div className="flex items-start gap-1.5" data-assignee-add-variable>
          <VariableInput value={variable} onChange={setVariable} placeholder="{{form.approvers}}" extraVariables={extraVariables}
            ariaLabel="Variable holding a user id, an email, or a list of them" wrapperClassName="min-w-0 flex-1" />
          <Button variant="secondary" size="sm" onClick={addVariable} disabled={!variable.trim()}>Add</Button>
          <Button variant="ghost" size="sm" onClick={() => { setVariable(''); setAdding(null) }}>Cancel</Button>
        </div>
      ) : adding === 'group' ? (
        <EntraGroupPicker selectedId="" selectedName=""
          onSelect={(id, name) => { if (id) write([...targets, { type: 'directory_group', id, ...(name ? { name } : {}) }]); setAdding(null) }} />
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs">
          <button type="button" className="inline-flex items-center gap-1 font-medium text-primary-text underline-offset-4 hover:underline" onClick={() => setAdding('variable')} data-assignee-add="variable">
            <Plus size={11} aria-hidden /> From a variable
          </button>
          {groupsAvailable && (
            <button type="button" className="inline-flex items-center gap-1 font-medium text-primary-text underline-offset-4 hover:underline" onClick={() => setAdding('group')} data-assignee-add="group">
              <Plus size={11} aria-hidden /> Directory group
            </button>
          )}
        </div>
      )}
      {adding === 'variable' && <p className="text-2xs text-fg-muted">A user id, an email, or a list of them.</p>}
      {!groupsAvailable && capabilities && targets.some((t) => t.type === 'directory_group') && (
        <InlineNotice tone="warning" title="Entra ID is not configured">
          <p className="text-xs">Directory group entries are skipped until Entra ID is reconnected (Settings → Directory sync).</p>
        </InlineNotice>
      )}

      <p className="text-2xs text-fg-muted" data-assignee-preview>
        {fixed.length > 0 && estimate === undefined ? 'Counting…' : assigneePreview(estimate ?? 0, dynamic)}
      </p>

      {several && (
        <fieldset className="space-y-1.5 rounded-lg bg-subtle p-2.5" data-assignees-modes>
          <legend className="sr-only">When several people get it</legend>
          {ASSIGNEE_MODES.map((m) => (
            <label key={m} className="flex cursor-pointer items-start gap-2">
              <input type="radio" name={`assignees_mode${radioName}`} className="mt-0.5" checked={mode === m}
                onChange={() => write(targets, { assignees_mode: m })} data-assignees-mode={m} />
              <span>
                <span className="block text-xs font-medium text-fg">{ASSIGNEE_MODE_LABELS[m]}</span>
                <span className="block text-2xs text-fg-muted">{ASSIGNEE_MODE_HELP[m]}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
    </div>
  )
}
