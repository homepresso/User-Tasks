/**
 * Several assignees on one workflow User Task — the config shape and the pure
 * rules shared by the designer, validation, the docs, MCP / the AI builder
 * and the engine. Client-safe (no server imports).
 *
 * Node config (new shape):
 *   assignees       a list of targets, any number, any mix:
 *                     { type: 'user', id, name? }                 a person
 *                     { type: 'variable', value }                 people from a {{variable}} / expression:
 *                                                                 a user id, an email, an array or a
 *                                                                 comma / semicolon separated list of them
 *                     { type: 'team', id, name? }                 every member of a team
 *                     { type: 'directory_group', id, name?, include_nested? }
 *                                                                 an Entra ID (AAD) group's members
 *                     { type: 'role', id, name? }                 everyone holding a role (id or slug, e.g. 'manager')
 *                     { type: 'initiator_manager' }               the manager of the person who started the run
 *                     { type: 'everyone' }                        every active member of the workspace
 *                     { type: 'all_teams' }                       every member of any team of the workspace
 *   assignees_mode   when the list resolves to more than one person:
 *                     'claim' (default): one task any of them can claim (first claim wins);
 *                     'everyone': one collaborative task, each person responds and the
 *                                 node's completion_rule decides (first_response, all_complete,
 *                                 consensus = at least N, unanimous, custom).
 *
 * The resolved set is de-duplicated and limited to active members of the
 * workspace; entries that resolve to nobody are run-log warnings. There is no
 * count limit. One resolved person → an ordinary individual task (as a
 * single assignee always was); exactly one team entry and nothing else → an
 * ordinary team task.
 *
 * Old configs (assignment_type individual | team | aad_group with
 * assignee_id / assignee_variable / assignee_relation / team_id /
 * aad_group_*) keep running unchanged in the engine: `assignees` absent or
 * empty means the legacy fields apply. The designer shows a legacy config as
 * chips (legacyAssigneeTargets) and writes the new shape once edited.
 */

export const MULTI_ASSIGNMENT = 'multiple'

export const ASSIGNEE_TARGET_TYPES = ['user', 'variable', 'team', 'directory_group', 'role', 'initiator_manager', 'everyone', 'all_teams'] as const
export type AssigneeTargetType = (typeof ASSIGNEE_TARGET_TYPES)[number]

export type AssigneeTarget =
  | { type: 'user'; id: string; name?: string }
  | { type: 'variable'; value: string }
  | { type: 'team'; id: string; name?: string }
  | { type: 'directory_group'; id: string; name?: string; include_nested?: boolean }
  | { type: 'role'; id: string; name?: string }
  | { type: 'initiator_manager' }
  | { type: 'everyone' }
  | { type: 'all_teams' }

export const ASSIGNEE_MODES = ['claim', 'everyone'] as const
export type AssigneeMode = (typeof ASSIGNEE_MODES)[number]

export const ASSIGNEE_MODE_LABELS: Record<AssigneeMode, string> = {
  claim: 'One person claims it',
  everyone: 'Everyone gets it',
}

export const ASSIGNEE_MODE_HELP: Record<AssigneeMode, string> = {
  claim: 'One task. Everyone on the list sees it as Queued with Claim; the first to claim it becomes the assignee.',
  everyone: 'One shared task. Each person responds; the completion rule below decides when it is done.',
}

export const SPECIAL_TARGET_LABELS = {
  everyone: 'Everyone in the workspace',
  all_teams: 'All teams',
  initiator_manager: "Starter's manager",
  variable: 'From a variable',
} as const

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export function normaliseAssigneeMode(value: unknown): AssigneeMode {
  return value === 'everyone' ? 'everyone' : 'claim'
}

/** One raw entry → a target, or null when it is not one (unknown type, missing id / value). */
export function normaliseAssigneeTarget(raw: unknown): AssigneeTarget | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const name = str(r.name) || undefined
  switch (r.type) {
    case 'user': case 'team': case 'role': {
      const id = str(r.id)
      return id ? { type: r.type, id, ...(name ? { name } : {}) } : null
    }
    case 'directory_group': {
      const id = str(r.id)
      return id ? { type: 'directory_group', id, ...(name ? { name } : {}), ...(r.include_nested === false ? { include_nested: false } : {}) } : null
    }
    case 'variable': {
      const value = str(r.value)
      return value ? { type: 'variable', value } : null
    }
    case 'initiator_manager': case 'everyone': case 'all_teams':
      return { type: r.type }
    default:
      return null
  }
}

/** A stable key per target (de-duplicating the list, React keys). */
export function assigneeTargetKey(t: AssigneeTarget): string {
  switch (t.type) {
    case 'user': case 'team': case 'role': case 'directory_group': return `${t.type}:${t.id}`
    case 'variable': return `variable:${t.value}`
    default: return t.type
  }
}

/** The node's targets: normalised, invalid entries dropped, duplicates removed. */
export function assigneeTargetsOf(config: Record<string, unknown> | null | undefined): AssigneeTarget[] {
  const list = (config ?? {}).assignees
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: AssigneeTarget[] = []
  for (const raw of list) {
    const t = normaliseAssigneeTarget(raw)
    if (!t) continue
    const key = assigneeTargetKey(t)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/** Does the node use the new `assignees` list (else the legacy single-assignee fields apply)? */
export function usesAssigneeList(config: Record<string, unknown> | null | undefined): boolean {
  const list = (config ?? {}).assignees
  return Array.isArray(list) && list.length > 0
}

/**
 * A legacy single-assignee config read as a list (the designer's chips). The
 * legacy initiator_manager falls back to assignee_id when the starter has no
 * manager; as a list both are targets.
 */
export function legacyAssigneeTargets(config: Record<string, unknown> | null | undefined): AssigneeTarget[] {
  const c = config ?? {}
  const type = str(c.assignment_type) || 'individual'
  if (type === 'team') return str(c.team_id) ? [{ type: 'team', id: str(c.team_id), ...(str(c.team_name) ? { name: str(c.team_name) } : {}) }] : []
  if (type === 'aad_group') {
    return str(c.aad_group_id)
      ? [{ type: 'directory_group', id: str(c.aad_group_id), ...(str(c.aad_group_name) ? { name: str(c.aad_group_name) } : {}), ...(c.aad_include_nested === false ? { include_nested: false } : {}) }]
      : []
  }
  const out: AssigneeTarget[] = []
  if (c.assignee_relation === 'initiator_manager') out.push({ type: 'initiator_manager' })
  if (str(c.assignee_variable)) out.push({ type: 'variable', value: str(c.assignee_variable) })
  if (str(c.assignee_id)) out.push({ type: 'user', id: str(c.assignee_id), ...(str(c.assignee_name) ? { name: str(c.assignee_name) } : {}) })
  return out
}

/** The targets the designer shows: the list, else the legacy fields read as one. */
export function effectiveAssigneeTargets(config: Record<string, unknown> | null | undefined): AssigneeTarget[] {
  return usesAssigneeList(config) ? assigneeTargetsOf(config) : legacyAssigneeTargets(config)
}

/** The legacy fields the new shape replaces (cleared when the list is written). */
export const LEGACY_ASSIGNEE_KEYS = [
  'assignee_id', 'assignee_name', 'assignee_variable', 'assignee_relation', 'team_id', 'team_name',
  'aad_group_id', 'aad_group_name', 'aad_group_mode', 'aad_include_nested',
] as const

/**
 * The config update that stores `targets` as the node's assignees: the list,
 * assignment_type 'multiple', the mode carried over from a legacy AAD group,
 * and the legacy fields cleared (set to undefined so a batch update drops them).
 */
export function assigneesUpdate(config: Record<string, unknown>, targets: AssigneeTarget[]): Record<string, unknown> {
  const update: Record<string, unknown> = {}
  for (const key of LEGACY_ASSIGNEE_KEYS) update[key] = undefined
  update.assignees = targets
  update.assignment_type = MULTI_ASSIGNMENT
  if (config.assignees_mode === undefined && config.assignment_type === 'aad_group' && config.aad_group_mode === 'everyone') update.assignees_mode = 'everyone'
  return update
}

/** Could the list reach more than one person (so the mode and completion rule matter)? */
export function mayResolveToSeveral(targets: AssigneeTarget[]): boolean {
  if (targets.length > 1) return true
  const only = targets[0]
  return Boolean(only && only.type !== 'user' && only.type !== 'initiator_manager')
}

/** Validation errors for the list (the legacy fields validate as before). */
export function assigneeListValidationErrors(config: Record<string, unknown>, env: { entraGroups?: boolean } = {}): string[] {
  const list = config.assignees
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) return ['Assignees must be a list']
  const errors: string[] = []
  list.forEach((raw, i) => {
    if (!normaliseAssigneeTarget(raw)) {
      const type = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).type : undefined
      errors.push(typeof type === 'string' && (ASSIGNEE_TARGET_TYPES as readonly string[]).includes(type)
        ? `Assignee ${i + 1} (${type}) needs ${type === 'variable' ? 'a value' : 'an id'}`
        : `Assignee ${i + 1}: type must be one of ${ASSIGNEE_TARGET_TYPES.join(', ')}`)
    }
  })
  if (Array.isArray(list) && list.length > 0 && config.assignees_mode !== undefined && config.assignees_mode !== null && config.assignees_mode !== ''
    && !(ASSIGNEE_MODES as readonly string[]).includes(String(config.assignees_mode))) {
    errors.push('Assignee mode must be claim or everyone')
  }
  if (env.entraGroups === false && assigneeTargetsOf(config).some((t) => t.type === 'directory_group')) {
    errors.push('Directory group assignees need an enabled Entra ID directory connection (Settings → Directory sync)')
  }
  return errors
}

/** One target as text ("Finance team", "Everyone in the workspace"). */
export function describeAssigneeTarget(t: AssigneeTarget, names: { users?: Map<string, string>; teams?: Map<string, string>; roles?: Map<string, string> } = {}): string {
  switch (t.type) {
    case 'user': return t.name || names.users?.get(t.id) || t.id
    case 'team': return `${t.name || names.teams?.get(t.id) || t.id} (team)`
    case 'role': return `everyone with the ${t.name || names.roles?.get(t.id) || t.id} role`
    case 'directory_group': return `the directory group ${t.name || t.id}`
    case 'variable': return `the people in ${t.value}`
    case 'initiator_manager': return "the starter's manager"
    case 'everyone': return 'everyone in the workspace'
    case 'all_teams': return 'every member of any team'
  }
}

/** "a, b and c" */
export function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/**
 * The designer's preview line. `estimate` is the number of distinct people
 * the fixed targets reach (people, teams, roles, everyone, all teams);
 * `dynamic` counts targets only known at run time (variables, the starter's
 * manager, directory groups).
 */
export function assigneePreview(estimate: number, dynamic: number): string {
  if (estimate === 0 && dynamic === 0) return 'Nobody yet: the task would wait unassigned'
  const people = `${estimate.toLocaleString('en-US')} ${estimate === 1 ? 'person' : 'people'}`
  if (dynamic === 0) return estimate === 1 ? 'Goes to 1 person' : `Goes to about ${people}`
  const runtime = `${dynamic === 1 ? 'one entry' : `${dynamic} entries`} resolved when the task is created`
  return estimate === 0 ? `Goes to the people from ${runtime}` : `Goes to about ${people}, plus ${runtime}`
}

/* ── Showing several assignees ─────────────────────────────────────────── */

/** What a task stores about its assignment (tasks.metadata.assignees). */
export interface TaskAssigneeSummary {
  /** Labels of the step's targets, e.g. ["Everyone in the workspace"], ["Finance (team)", "Alex Doe"]. */
  targets: string[]
  /** People the task went to. */
  count: number
  mode: AssigneeMode
}

/**
 * How a list shows several assignees: one name, "Alex and Sam",
 * "Alex and 36 others", or the target label when the task went to a whole
 * group ("Everyone in the workspace", "Finance (team)").
 */
export function assigneesLabel(input: { names: string[]; total?: number | null; targets?: string[] | null; emptyLabel?: string }): string {
  const names = input.names.filter(Boolean)
  const total = Math.max(input.total ?? names.length, names.length)
  const targets = (input.targets ?? []).filter(Boolean)
  if (targets.length === 1 && total > 2 && !names.length) return targets[0]
  if (targets.length === 1 && total > 2 && /^(everyone|all |every )/i.test(targets[0])) return targets[0]
  if (!total) return input.emptyLabel ?? 'Unassigned'
  if (!names.length) return `${total.toLocaleString('en-US')} ${total === 1 ? 'person' : 'people'}`
  if (total === 1) return names[0]
  if (total === 2 && names.length >= 2) return `${names[0]} and ${names[1]}`
  const others = total - 1
  return `${names[0]} and ${others.toLocaleString('en-US')} ${others === 1 ? 'other' : 'others'}`
}

/* ── Designer picker (pure) ────────────────────────────────────────────── */

export interface PickerOption { value: string; label: string; subtitle?: string; group: string; keywords?: string[] }

/** Targets the multi-select itself offers (variables and directory groups have their own inputs). */
export const PICKER_TARGET_TYPES = new Set<AssigneeTargetType>(['user', 'team', 'role', 'everyone', 'all_teams', 'initiator_manager'])

/** The multi-select's options: the special targets, then people, teams and roles. */
export function assigneePickerOptions(input: {
  users: Array<{ id: string; display_name?: string | null; email?: string | null }>
  teams: Array<{ id: string; name?: string | null }>
  roles: Array<{ id: string; name?: string | null; slug?: string | null }>
}): PickerOption[] {
  return [
    { value: 'everyone', label: SPECIAL_TARGET_LABELS.everyone, subtitle: 'Every active member', group: 'Everyone', keywords: ['all', 'workspace', 'organisation', 'organization'] },
    { value: 'all_teams', label: SPECIAL_TARGET_LABELS.all_teams, subtitle: 'Every member of any team', group: 'Everyone', keywords: ['teams', 'groups'] },
    { value: 'initiator_manager', label: SPECIAL_TARGET_LABELS.initiator_manager, subtitle: 'Manager of the person who started the workflow', group: 'Everyone', keywords: ['manager', 'starter', 'initiator', 'boss'] },
    ...input.users.map((u) => ({ value: `user:${u.id}`, label: u.display_name || u.email || u.id, subtitle: u.display_name && u.email ? u.email : undefined, group: 'People' })),
    ...input.teams.map((t) => ({ value: `team:${t.id}`, label: t.name || t.id, subtitle: 'Team', group: 'Teams' })),
    ...input.roles.map((r) => ({ value: `role:${r.id}`, label: r.name || r.slug || r.id, subtitle: 'Everyone with this role', group: 'Roles', keywords: r.slug ? [r.slug] : [] })),
  ]
}

/**
 * The multi-select's new values merged into the list: picker targets follow
 * the values (in the order chosen), names come from the options, variable
 * and directory group entries are kept.
 */
export function targetsFromPickerValues(current: AssigneeTarget[], values: string[], options: PickerOption[]): AssigneeTarget[] {
  const byValue = new Map(options.map((o) => [o.value, o]))
  const existing = new Map(current.map((t) => [assigneeTargetKey(t), t]))
  const picked: AssigneeTarget[] = []
  for (const value of values) {
    const known = existing.get(value)
    if (known) { picked.push(known); continue }
    const [type, ...rest] = value.split(':')
    const id = rest.join(':')
    const name = byValue.get(value)?.label
    const t = normaliseAssigneeTarget({ type, id, name })
    if (t && PICKER_TARGET_TYPES.has(t.type)) picked.push(t)
  }
  return [...picked, ...current.filter((t) => !PICKER_TARGET_TYPES.has(t.type))]
}

/** The multi-select's values for a list. */
export function pickerValuesOf(targets: AssigneeTarget[]): string[] {
  return targets.filter((t) => PICKER_TARGET_TYPES.has(t.type)).map(assigneeTargetKey)
}

/** What the preview estimate counts (fixed targets) and how many entries resolve only at run time. */
export function estimateInput(targets: AssigneeTarget[]): { fixed: Array<{ type: 'user' | 'team' | 'role' | 'everyone' | 'all_teams'; id?: string }>; dynamic: number } {
  const fixed: Array<{ type: 'user' | 'team' | 'role' | 'everyone' | 'all_teams'; id?: string }> = []
  let dynamic = 0
  for (const t of targets) {
    if (t.type === 'user' || t.type === 'team' || t.type === 'role') fixed.push({ type: t.type, id: t.id })
    else if (t.type === 'everyone' || t.type === 'all_teams') fixed.push({ type: t.type })
    else dynamic++
  }
  return { fixed, dynamic }
}
