/**
 * Several assignees on a User Task — the pure rules (lib/tasks/multi-assignee.ts):
 * config shape, legacy configs read as a list, validation (workflow
 * validation and wiring too), the designer picker's logic, the preview line,
 * the labels lists show, and how variable values are read
 * (lib/tasks/multi-assignee-runtime.ts flattenAssigneeValues).
 */
import { describe, expect, it } from 'vitest'
/* eslint-disable @typescript-eslint/no-explicit-any -- mock clients */
import {
  assigneeListValidationErrors, assigneePickerOptions, assigneePreview, assigneesLabel, assigneesUpdate,
  assigneeTargetsOf, effectiveAssigneeTargets, estimateInput, legacyAssigneeTargets, mayResolveToSeveral,
  normaliseAssigneeMode, pickerValuesOf, targetsFromPickerValues, usesAssigneeList, type AssigneeTarget,
} from '@/lib/tasks/multi-assignee'
import { flattenAssigneeValues } from '@/lib/tasks/multi-assignee-runtime'
import { validateNode } from '@/lib/workflow-validation'
import { userTaskIsUnassigned } from '@/lib/workflow-wiring'
import { getNodeConfigSummary } from '@/lib/workflow-utils'
import { runTaskWho } from '@/lib/run-tasks'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const TEAM = '00000000-0000-4000-8000-0000000000f1'

describe('config shape', () => {
  it('normalises the list: invalid entries dropped, duplicates removed, no count limit', () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ type: 'user', id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}` }))
    expect(assigneeTargetsOf({ assignees: many })).toHaveLength(5000)
    expect(assigneeTargetsOf({ assignees: [
      { type: 'user', id: A }, { type: 'user', id: A }, { type: 'user' }, { type: 'nope', id: A }, null,
      { type: 'variable', value: ' {{x}} ' }, { type: 'everyone' }, { type: 'everyone' }, { type: 'directory_group', id: 'g', include_nested: false },
    ] })).toEqual([
      { type: 'user', id: A }, { type: 'variable', value: '{{x}}' }, { type: 'everyone' }, { type: 'directory_group', id: 'g', include_nested: false },
    ])
    expect(usesAssigneeList({ assignees: [] })).toBe(false)
    expect(usesAssigneeList({ assignees: [{ type: 'everyone' }] })).toBe(true)
    expect(normaliseAssigneeMode('everyone')).toBe('everyone')
    expect(normaliseAssigneeMode(undefined)).toBe('claim')
  })

  it('reads legacy single-assignee configs as a one-entry list (or two: manager + fallback)', () => {
    expect(legacyAssigneeTargets({ assignee_id: A, assignee_name: 'Alex' })).toEqual([{ type: 'user', id: A, name: 'Alex' }])
    expect(legacyAssigneeTargets({ assignment_type: 'team', team_id: TEAM })).toEqual([{ type: 'team', id: TEAM }])
    expect(legacyAssigneeTargets({ assignment_type: 'aad_group', aad_group_id: 'g1', aad_group_name: 'Finance', aad_include_nested: false }))
      .toEqual([{ type: 'directory_group', id: 'g1', name: 'Finance', include_nested: false }])
    expect(legacyAssigneeTargets({ assignee_relation: 'initiator_manager', assignee_id: A })).toEqual([{ type: 'initiator_manager' }, { type: 'user', id: A }])
    expect(legacyAssigneeTargets({ assignee_variable: '{{who}}' })).toEqual([{ type: 'variable', value: '{{who}}' }])
    expect(effectiveAssigneeTargets({ assignee_id: A, assignees: [{ type: 'everyone' }] })).toEqual([{ type: 'everyone' }])
  })

  it('writing the list clears the legacy fields and carries the AAD mode over', () => {
    const update = assigneesUpdate({ assignment_type: 'aad_group', aad_group_id: 'g', aad_group_mode: 'everyone' }, [{ type: 'directory_group', id: 'g' }])
    expect(update).toMatchObject({ assignment_type: 'multiple', assignees: [{ type: 'directory_group', id: 'g' }], assignees_mode: 'everyone' })
    expect('aad_group_id' in update && update.aad_group_id === undefined).toBe(true)
    expect(update.assignee_id).toBeUndefined()
  })

  it('knows when several people may get it', () => {
    expect(mayResolveToSeveral([{ type: 'user', id: A }])).toBe(false)
    expect(mayResolveToSeveral([{ type: 'initiator_manager' }])).toBe(false)
    expect(mayResolveToSeveral([{ type: 'team', id: TEAM }])).toBe(true)
    expect(mayResolveToSeveral([{ type: 'user', id: A }, { type: 'user', id: B }])).toBe(true)
  })
})

describe('validation', () => {
  it('list errors', () => {
    expect(assigneeListValidationErrors({ assignees: 'x' })).toEqual(['Assignees must be a list'])
    expect(assigneeListValidationErrors({ assignees: [{ type: 'team' }, { type: 'boss' }] })).toEqual([
      'Assignee 1 (team) needs an id',
      expect.stringMatching(/^Assignee 2: type must be one of user, variable/),
    ])
    expect(assigneeListValidationErrors({ assignees: [{ type: 'everyone' }], assignees_mode: 'some' })).toEqual(['Assignee mode must be claim or everyone'])
    expect(assigneeListValidationErrors({ assignees: [{ type: 'directory_group', id: 'g' }] }, { entraGroups: false })[0]).toMatch(/Entra ID/)
  })

  it('workflow validation and wiring accept the list, and keep the legacy rules', () => {
    const errors = (config: Record<string, unknown>) => validateNode({ id: 'n', type: 'user_task', label: 'Approve', config: { task_title: 'Approve', ...config } } as any)
    expect(errors({ assignees: [{ type: 'everyone' }] })).toEqual([])
    expect(errors({ assignment_type: 'multiple', assignees: [] })).toContain('Assignee required')
    expect(errors({ assignees: [{ type: 'team' }] })).toContain('Assignee 1 (team) needs an id')
    expect(errors({ assignment_type: 'individual', assignee_id: A })).toEqual([])
    expect(errors({ assignment_type: 'individual' })).toContain('Assignee required')
    expect(userTaskIsUnassigned({ assignees: [{ type: 'all_teams' }] })).toBe(false)
    expect(userTaskIsUnassigned({ assignment_type: 'multiple', assignees: [] })).toBe(true)
    expect(userTaskIsUnassigned({ assignee_id: A })).toBe(false)
  })

  it('the node summary names the list', () => {
    expect(getNodeConfigSummary({ type: 'user_task', config: { task_title: 'Approve', assignees: [{ type: 'everyone' }, { type: 'team', id: TEAM, name: 'Finance' }], assignees_mode: 'everyone' } }))
      .toBe('Approve → everyone in the workspace +1 (everyone)')
  })
})

describe('designer picker', () => {
  const options = assigneePickerOptions({
    users: [{ id: A, display_name: 'Alex Doe', email: 'alex@example.test' }],
    teams: [{ id: TEAM, name: 'Finance' }],
    roles: [{ id: B, name: 'Manager', slug: 'manager' }],
  })

  it('offers the special targets first, then people, teams and roles', () => {
    expect(options.map((o) => o.value)).toEqual(['everyone', 'all_teams', 'initiator_manager', `user:${A}`, `team:${TEAM}`, `role:${B}`])
    expect(options.find((o) => o.value === `user:${A}`)).toMatchObject({ label: 'Alex Doe', subtitle: 'alex@example.test', group: 'People' })
  })

  it('maps chosen values to targets, keeping variables and directory groups', () => {
    const current: AssigneeTarget[] = [{ type: 'variable', value: '{{x}}' }, { type: 'directory_group', id: 'g' }]
    const next = targetsFromPickerValues(current, [`team:${TEAM}`, 'everyone', `user:${A}`], options)
    expect(next).toEqual([
      { type: 'team', id: TEAM, name: 'Finance' }, { type: 'everyone' }, { type: 'user', id: A, name: 'Alex Doe' },
      { type: 'variable', value: '{{x}}' }, { type: 'directory_group', id: 'g' },
    ])
    expect(pickerValuesOf(next)).toEqual([`team:${TEAM}`, 'everyone', `user:${A}`])
    expect(targetsFromPickerValues(next, ['everyone'], options)).toEqual([{ type: 'everyone' }, { type: 'variable', value: '{{x}}' }, { type: 'directory_group', id: 'g' }])
  })

  it('the preview line', () => {
    expect(estimateInput([{ type: 'user', id: A }, { type: 'everyone' }, { type: 'variable', value: '{{x}}' }, { type: 'initiator_manager' }]))
      .toEqual({ fixed: [{ type: 'user', id: A }, { type: 'everyone' }], dynamic: 2 })
    expect(assigneePreview(37, 0)).toBe('Goes to about 37 people')
    expect(assigneePreview(1, 0)).toBe('Goes to 1 person')
    expect(assigneePreview(10000, 1)).toBe('Goes to about 10,000 people, plus 1 entry worked out at run time')
    expect(assigneePreview(0, 1)).toBe('Assignee worked out when the task is created')
    expect(assigneePreview(0, 2)).toBe('Assignees worked out when the task is created')
    expect(assigneePreview(0, 0)).toMatch(/Nobody yet/)
  })
})

describe('labels for several assignees', () => {
  it('"Alex and 36 others", a whole group by its name', () => {
    expect(assigneesLabel({ names: ['Alex'], total: 37 })).toBe('Alex and 36 others')
    expect(assigneesLabel({ names: ['Alex', 'Sam'], total: 2 })).toBe('Alex and Sam')
    expect(assigneesLabel({ names: ['Alex'], total: 2 })).toBe('Alex and 1 other')
    expect(assigneesLabel({ names: ['Alex'], total: 10000, targets: ['Everyone in the workspace'] })).toBe('Everyone in the workspace')
    expect(assigneesLabel({ names: [], total: 40, targets: ['Finance (team)'] })).toBe('Finance (team)')
    expect(assigneesLabel({ names: ['Alex'], total: 40, targets: ['Finance (team)'] })).toBe('Alex and 39 others')
    expect(assigneesLabel({ names: [], total: 0 })).toBe('Unassigned')
  })

  it('the process view uses them for big tasks', () => {
    const person = (name: string) => ({ id: name, name, avatar_url: null, role: 'collaborator' as const, status: 'queued' as const })
    expect(runTaskWho({ assignees: [person('Alex'), person('Sam')], team: null })).toBe('Alex +1')
    expect(runTaskWho({ assignees: [person('Alex'), person('Sam')], team: null, assignee_total: 37 })).toBe('Alex and 36 others')
    expect(runTaskWho({ assignees: [person('Alex')], team: null, assignee_total: 900, assignee_targets: ['Everyone in the workspace'] })).toBe('Everyone in the workspace')
  })
})

describe('variable values', () => {
  it('reads ids, emails, arrays, JSON lists, separated strings and objects', () => {
    expect(flattenAssigneeValues(`${A}, ${B}`)).toEqual([A, B])
    expect(flattenAssigneeValues([A, { id: B }, { email: 'x@example.test' }, null, ''])).toEqual([A, B, 'x@example.test'])
    expect(flattenAssigneeValues(JSON.stringify([A, B]))).toEqual([A, B])
    expect(flattenAssigneeValues('a@example.test; b@example.test\nc@example.test')).toEqual(['a@example.test', 'b@example.test', 'c@example.test'])
    expect(flattenAssigneeValues(undefined)).toEqual([])
  })
})

describe('acting on a task with thousands of collaborators (lib/task-authz.ts loadTaskActorFacts)', () => {
  it('finds the actor\'s own row past the first 1,000 (the list read is capped)', async () => {
    const { loadTaskActorFacts } = await import('@/lib/task-authz')
    const ids = Array.from({ length: 5000 }, (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`)
    const me = ids[4999]
    const db = {
      from: () => {
        const filters: Record<string, unknown> = {}
        const b: any = {
          select: () => b, in: () => b, maybeSingle: () => Promise.resolve({ data: null }),
          eq: (col: string, v: unknown) => { filters[col] = v; return b },
          limit: () => b,
          then: (resolve: (v: any) => void) => resolve({
            // Every read stops at 1,000 rows, like the data API.
            data: (filters.user_id ? ids.filter((id) => id === filters.user_id) : ids).slice(0, 1000).map((user_id) => ({ user_id })),
          }),
        }
        return b
      },
    }
    const facts = await loadTaskActorFacts(db, { id: 't1', tenant_id: 'ten1', assignee_id: null } as any, me, { workflowManagerOf: false, index: { byManager: new Map(), managerOf: new Map() } as any })
    expect(facts.isAssignee).toBe(true)
  })
})

describe('export / import of the assignees list (lib/portability)', () => {
  it('people and teams in the list become package requirements; roles are dependencies and remap on install', async () => {
    const { scanAssetReferences } = await import('@/lib/portability/dependencies')
    const { remapKnownIds } = await import('@/lib/portability/id-maps')
    const ROLE = '00000000-0000-4000-8000-0000000000e1'
    const workflow = { id: 'w', nodes: [{ id: 'n', type: 'user_task', config: { assignees: [
      { type: 'user', id: A }, { type: 'team', id: TEAM }, { type: 'role', id: ROLE }, { type: 'everyone' }, { type: 'role', id: 'manager' },
    ] } }] }
    const scanned = scanAssetReferences(workflow)
    expect(scanned.people).toEqual([
      { kind: 'user', id: A, path: ['nodes', 0, 'config', 'assignees', 0, 'id'] },
      { kind: 'team', id: TEAM, path: ['nodes', 0, 'config', 'assignees', 1, 'id'] },
    ])
    expect(scanned.refs).toContainEqual({ type: 'role', id: ROLE, path: ['nodes', 0, 'config', 'assignees', 2, 'id'] })
    const maps: any = new Proxy({}, { get: (_t, key) => (key === 'role' ? { [ROLE]: B } : {}) })
    const remapped = remapKnownIds(workflow, maps) as typeof workflow
    expect(remapped.nodes[0].config.assignees[2]).toEqual({ type: 'role', id: B })
    expect(remapped.nodes[0].config.assignees[4]).toEqual({ type: 'role', id: 'manager' })
  })
})
