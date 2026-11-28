import type { SupabaseClient } from '@supabase/supabase-js'
import { chunked, keysetAll } from '@/lib/jobs/keyset-pages'
import { managerOfInitiator } from '@/lib/reporting-lines'
import { EntraGroupsUnavailableError, resolveEntraGroupAssignees, syncedTeamIds } from '@/lib/directory-sync/entra-groups'
import {
  assigneeTargetsOf, describeAssigneeTarget, normaliseAssigneeMode,
  type AssigneeMode, type AssigneeTarget, type TaskAssigneeSummary,
} from '@/lib/tasks/multi-assignee'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows */

/**
 * Run time of a User Task with an `assignees` list (lib/tasks/multi-assignee.ts):
 * who gets the task. Set-based, batched reads — "Everyone" in a workspace of
 * 10,000 members is ten keyset pages, never one unbounded select (the data
 * API cuts those at max_rows) and never an `in()` list long enough to break
 * a URL. The engine (lib/workflow-engine.ts, user_task) creates the task from
 * the plan:
 *
 *  - single:     exactly one person resolved — an ordinary individual task;
 *  - team:       the list is exactly one team — an ordinary team task (claim);
 *  - claim:      several people — one unassigned task, each a claim candidate
 *                (task_assignees role 'candidate'); the first claim wins;
 *  - everyone:   several people — one collaborative task, each an assignee;
 *                the node's completion_rule decides when it is done;
 *  - unassigned: nobody resolved (each skipped entry is a warning).
 *
 * Only people who can see the task by the TASK VISIBILITY rule
 * (lib/task-authz.ts) are resolved: an active membership of the workspace,
 * or it being their home workspace with no membership row (legacy
 * single-workspace users), and not deleted.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+$/
/** Rows per keyset page (Supabase's default max_rows). */
export const ASSIGNEE_PAGE = 1000
/** ids per `in()` filter. */
export const ASSIGNEE_CHUNK = 200
/** Members read from Microsoft Graph for one directory group. */
const DIRECTORY_GROUP_MEMBERS_MAX = 100_000

export type MultiAssigneePlan =
  | { kind: 'unassigned' }
  | { kind: 'single'; userId: string }
  | { kind: 'team'; teamId: string }
  | { kind: 'claim'; userIds: string[] }
  | { kind: 'everyone'; userIds: string[] }

export interface MultiAssigneeResult {
  plan: MultiAssigneePlan
  logs: Array<{ level: 'info' | 'warn'; message: string }>
  /** Stored on the task (metadata.assignees). */
  summary: TaskAssigneeSummary
}

export interface ResolveDeps {
  /** Resolves a variable / expression entry (the engine's resolveExpression). */
  resolveValue: (expression: string) => unknown
  /** The person who started the run (the starter's manager target). */
  startedBy?: unknown
  /** Test seam for directory groups. */
  resolveGroup?: typeof resolveEntraGroupAssignees
}

/** Every value a variable entry produced: ids / emails from strings (comma, semicolon or newline separated), arrays and { id | user_id | email } objects. */
export function flattenAssigneeValues(value: unknown, depth = 0): string[] {
  if (value === null || value === undefined || depth > 4) return []
  if (Array.isArray(value)) return value.flatMap((v) => flattenAssigneeValues(v, depth + 1))
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>
    const pick = o.id ?? o.user_id ?? o.email ?? o.value
    return pick === undefined ? [] : flattenAssigneeValues(pick, depth + 1)
  }
  const text = String(value).trim()
  if (!text) return []
  if (text.startsWith('[') && text.endsWith(']')) {
    try { return flattenAssigneeValues(JSON.parse(text), depth + 1) } catch { /* not JSON: split below */ }
  }
  return text.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean)
}

async function rows(query: PromiseLike<{ data: any; error: any }>): Promise<any[]> {
  const { data, error } = await query
  if (error) throw new Error(error.message)
  return (data ?? []) as any[]
}

/**
 * The ids among `ids` who are people of the workspace (see above), in the
 * given order. Batched: two reads per ASSIGNEE_CHUNK ids.
 */
export async function activeWorkspacePeople(db: SupabaseClient, tenantId: string, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  const valid = [...new Set(ids.filter((id) => UUID_RE.test(id)))]
  for (const part of chunked(valid, ASSIGNEE_CHUNK)) {
    const [memberships, users] = await Promise.all([
      rows((db as any).from('user_memberships').select('user_id, is_active').eq('tenant_id', tenantId).in('user_id', part)),
      rows((db as any).from('users').select('id, tenant_id, deleted_at').in('id', part)),
    ])
    const membership = new Map(memberships.map((m) => [String(m.user_id), m.is_active !== false]))
    for (const u of users) {
      if (u.deleted_at) continue
      const id = String(u.id)
      const active = membership.has(id) ? membership.get(id) : String(u.tenant_id) === tenantId
      if (active) out.add(id)
    }
  }
  return out
}

/** Every person of the workspace (active memberships, plus legacy home users without a membership row). */
export async function everyoneInWorkspace(db: SupabaseClient, tenantId: string): Promise<string[]> {
  const memberships = await keysetAll<any>(() => (db as any).from('user_memberships')
    // FK hint: user_memberships has two foreign keys to users (user_id, manager_user_id).
    .select('id, user_id, is_active, user:users!user_memberships_user_id_fkey!inner(deleted_at)').eq('tenant_id', tenantId), ASSIGNEE_PAGE)
  const known = new Set<string>()
  const out: string[] = []
  for (const m of memberships) {
    const id = String(m.user_id)
    known.add(id)
    const user = Array.isArray(m.user) ? m.user[0] : m.user
    if (m.is_active !== false && !user?.deleted_at) out.push(id)
  }
  const home = await keysetAll<any>(() => (db as any).from('users').select('id').eq('tenant_id', tenantId).is('deleted_at', null), ASSIGNEE_PAGE)
  for (const u of home) if (!known.has(String(u.id))) out.push(String(u.id))
  return out
}

/** Members of these teams (teams of this workspace only), paged. */
async function teamMembers(db: SupabaseClient, tenantId: string, teamIds: string[] | 'all'): Promise<{ userIds: string[]; teams: Map<string, string> }> {
  const teams = new Map<string, string>()
  if (teamIds === 'all') {
    for (const t of await keysetAll<any>(() => (db as any).from('teams').select('id, name').eq('tenant_id', tenantId), ASSIGNEE_PAGE)) teams.set(String(t.id), String(t.name ?? ''))
  } else {
    for (const part of chunked(teamIds.filter((id) => UUID_RE.test(id)), ASSIGNEE_CHUNK)) {
      for (const t of await rows((db as any).from('teams').select('id, name').eq('tenant_id', tenantId).in('id', part))) teams.set(String(t.id), String(t.name ?? ''))
    }
  }
  const userIds: string[] = []
  for (const part of chunked([...teams.keys()], ASSIGNEE_CHUNK)) {
    const members = await keysetAll<any>(() => (db as any).from('user_teams').select('id, user_id').in('team_id', part), ASSIGNEE_PAGE)
    for (const m of members) userIds.push(String(m.user_id))
  }
  return { userIds, teams }
}

/** Holders of these roles (an id or a slug), paged. */
async function roleHolders(db: SupabaseClient, tenantId: string, refs: string[]): Promise<{ userIds: string[]; roles: Map<string, { id: string; name: string }> }> {
  const roles = new Map<string, { id: string; name: string }>()
  const ids = refs.filter((r) => UUID_RE.test(r))
  const slugs = refs.filter((r) => !UUID_RE.test(r)).map((r) => r.toLowerCase())
  const found = [
    ...(ids.length ? await rows((db as any).from('roles').select('id, name, slug').eq('tenant_id', tenantId).in('id', ids)) : []),
    ...(slugs.length ? await rows((db as any).from('roles').select('id, name, slug').eq('tenant_id', tenantId).in('slug', slugs)) : []),
  ]
  for (const r of found) {
    const role = { id: String(r.id), name: String(r.name ?? r.slug ?? '') }
    roles.set(String(r.id), role)
    if (r.slug) roles.set(String(r.slug).toLowerCase(), role)
  }
  const roleIds = [...new Set([...roles.values()].map((r) => r.id))]
  const userIds: string[] = []
  for (const part of chunked(roleIds, ASSIGNEE_CHUNK)) {
    const holders = await keysetAll<any>(() => (db as any).from('user_roles').select('id, user_id').eq('tenant_id', tenantId).in('role_id', part), ASSIGNEE_PAGE)
    for (const h of holders) userIds.push(String(h.user_id))
  }
  return { userIds, roles }
}

/** Users by email (case-insensitive), batched. */
async function usersByEmail(db: SupabaseClient, emails: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(emails.map((e) => e.toLowerCase()))]
  for (const part of chunked(unique, ASSIGNEE_CHUNK)) {
    for (const u of await rows((db as any).from('users').select('id, email').in('email', part))) if (u.email) out.set(String(u.email).toLowerCase(), String(u.id))
    // Emails stored with capitals: a case-insensitive pass for the ones not found.
    const missing = part.filter((e) => !out.has(e))
    for (const e of missing.slice(0, 50)) {
      const { data } = await (db as any).from('users').select('id, email').ilike('email', e.replace(/[\\%_]/g, (c) => `\\${c}`)).limit(1)
      const u = (data ?? [])[0]
      if (u?.email) out.set(String(u.email).toLowerCase(), String(u.id))
    }
  }
  return out
}

/** Who the targets reach — people named directly first (the first is the lead of an "everyone" task), then team / role members — de-duplicated, people of the workspace only. */
export async function resolveAssigneeTargets(db: SupabaseClient, tenantId: string, targets: AssigneeTarget[], deps: ResolveDeps): Promise<{
  userIds: string[]
  labels: string[]
  logs: MultiAssigneeResult['logs']
  /** The team of a single-team list (an ordinary team task), when it belongs to this workspace. */
  teamOnly: string | null
}> {
  const logs: MultiAssigneeResult['logs'] = []
  const warn = (message: string) => logs.push({ level: 'warn', message })
  const ordered: string[] = []
  const add = (ids: Iterable<string>) => { for (const id of ids) ordered.push(id) }
  const labels: string[] = []
  // People named directly (users, variables, the manager): checked against the workspace below.
  const direct = new Map<string, string>() // id → where it came from (warnings)
  // Group targets that only count people of the workspace anyway still go through the same check.
  let everyoneSet: Set<string> | null = null

  const teamTargets = targets.filter((t): t is Extract<AssigneeTarget, { type: 'team' }> => t.type === 'team')
  const roleTargets = targets.filter((t): t is Extract<AssigneeTarget, { type: 'role' }> => t.type === 'role')
  const [teamRes, roleRes] = await Promise.all([
    teamTargets.length ? teamMembers(db, tenantId, teamTargets.map((t) => t.id)) : Promise.resolve(null),
    roleTargets.length ? roleHolders(db, tenantId, roleTargets.map((t) => t.id)) : Promise.resolve(null),
  ])
  let teamOnly: string | null = null

  for (const t of targets) {
    // One entry failing to resolve (a database error) is a warning, never the whole step.
    try { await resolveOne(t) } catch (error) {
      warn(`Assignee entry ${describeAssigneeTarget(t)}: could not be resolved (${error instanceof Error ? error.message : String(error)}): skipped`)
    }
  }
  async function resolveOne(t: AssigneeTarget): Promise<void> {
    switch (t.type) {
      case 'user':
        labels.push(describeAssigneeTarget(t))
        if (!UUID_RE.test(t.id)) { warn(`Assignee ${t.id} is not a user id: skipped`); break }
        direct.set(t.id, `Assignee ${t.name ? `${t.name} (${t.id})` : t.id}`)
        add([t.id])
        break
      case 'variable': {
        labels.push(describeAssigneeTarget(t))
        let value: unknown
        try { value = deps.resolveValue(t.value) } catch (error) { warn(`Assignees from ${t.value}: could not resolve it (${error instanceof Error ? error.message : String(error)})`); break }
        const tokens = flattenAssigneeValues(value)
        if (!tokens.length) { warn(`Assignees from ${t.value}: it resolved to nobody`); break }
        const emails = tokens.filter((x) => !UUID_RE.test(x) && EMAIL_RE.test(x))
        const byEmail = emails.length ? await usersByEmail(db, emails) : new Map<string, string>()
        const bad: string[] = []
        for (const token of tokens) {
          const id = UUID_RE.test(token) ? token.toLowerCase() : byEmail.get(token.toLowerCase())
          if (!id) { bad.push(token); continue }
          if (!direct.has(id)) direct.set(id, `Assignee ${token} (from ${t.value})`)
          add([id])
        }
        if (bad.length) warn(`Assignees from ${t.value}: ${bad.length} value${bad.length === 1 ? '' : 's'} matched no user (${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''}): skipped`)
        break
      }
      case 'initiator_manager': {
        labels.push(describeAssigneeTarget(t))
        const manager = await managerOfInitiator(db as any, tenantId, deps.startedBy)
        if (!manager) { warn("The person who started the workflow has no manager in the reporting lines: the starter's manager entry was skipped"); break }
        if (!direct.has(manager)) direct.set(manager, 'The starter\'s manager')
        add([manager])
        break
      }
      case 'team': {
        const name = teamRes?.teams.get(t.id)
        labels.push(describeAssigneeTarget({ ...t, name: t.name || name }))
        if (name === undefined) { warn(`Team ${t.name || t.id} is not a team of this workspace: skipped`); break }
        if (targets.length === 1) teamOnly = t.id
        break
      }
      case 'role': {
        const role = roleRes?.roles.get(UUID_RE.test(t.id) ? t.id : t.id.toLowerCase())
        labels.push(describeAssigneeTarget({ ...t, name: t.name || role?.name }))
        if (!role) warn(`Role ${t.name || t.id} is not a role of this workspace: skipped`)
        break
      }
      case 'directory_group': {
        labels.push(describeAssigneeTarget(t))
        try {
          const resolved = await (deps.resolveGroup ?? resolveEntraGroupAssignees)(db, tenantId, t.id, { includeNested: t.include_nested !== false, max: Number.MAX_SAFE_INTEGER, maxFetched: DIRECTORY_GROUP_MEMBERS_MAX })
          const skipped = resolved.skippedNoAccount + resolved.skippedNotMember
          logs.push({ level: skipped ? 'warn' : 'info', message: `Directory group ${t.name || t.id}: ${resolved.userIds.length} of ${resolved.memberCount} member${resolved.memberCount === 1 ? '' : 's'}${skipped ? ` (skipped ${resolved.skippedNoAccount} without an account, ${resolved.skippedNotMember} not in this workspace)` : ''}` })
          add(resolved.userIds)
        } catch (error) {
          if (error instanceof EntraGroupsUnavailableError) { warn(`Directory group ${t.name || t.id}: Entra ID is not configured for this workspace: skipped`); break }
          const message = error instanceof Error ? error.message : String(error)
          const teamId = (await syncedTeamIds(db, tenantId, [t.id]).catch(() => new Map<string, string>())).get(t.id)
          if (teamId) {
            const members = await teamMembers(db, tenantId, [teamId])
            warn(`Directory group ${t.name || t.id}: Microsoft Graph failed (${message}): used the ${members.userIds.length} member${members.userIds.length === 1 ? '' : 's'} of its synced team instead`)
            add(members.userIds)
          } else {
            warn(`Directory group ${t.name || t.id}: could not read its members (${message}): skipped`)
          }
        }
        break
      }
      case 'everyone':
        labels.push('Everyone in the workspace')
        everyoneSet ??= new Set(await everyoneInWorkspace(db, tenantId))
        add(everyoneSet)
        break
      case 'all_teams': {
        labels.push('All teams')
        const all = await teamMembers(db, tenantId, 'all')
        add(all.userIds)
        break
      }
    }
  }
  // Team and role members (read in one batch up front).
  const groupIds = [...(teamRes?.userIds ?? []), ...(roleRes?.userIds ?? [])]

  const unique = [...new Set([...ordered, ...groupIds].map((id) => id.toLowerCase()))]
  const active = everyoneSet && unique.every((id) => everyoneSet!.has(id))
    ? everyoneSet
    : await activeWorkspacePeople(db, tenantId, everyoneSet ? unique.filter((id) => !everyoneSet!.has(id)) : unique).then((s) => {
        if (everyoneSet) for (const id of everyoneSet) s.add(id)
        return s
      })
  for (const [id, source] of direct) {
    if (!active.has(id.toLowerCase())) warn(`${source} is not a member of this workspace: skipped`)
  }
  const skippedGroup = groupIds.filter((id) => !active.has(id.toLowerCase())).length
  if (skippedGroup) warn(`${new Set(groupIds.filter((id) => !active.has(id.toLowerCase()))).size} team / role member(s) are not active in this workspace: skipped`)
  return { userIds: unique.filter((id) => active.has(id)), labels, logs, teamOnly }
}

/** Resolve the node's list and decide how the task is created. */
export async function planMultiAssignment(db: SupabaseClient, tenantId: string, config: Record<string, unknown>, deps: ResolveDeps & {
  /** The step has task rules (lib/tasks/task-rules.ts): everyone responds, even one person or one team's members. */
  rules?: boolean
} = { resolveValue: () => null }): Promise<MultiAssigneeResult> {
  const targets = assigneeTargetsOf(config)
  const mode: AssigneeMode = deps.rules ? 'everyone' : normaliseAssigneeMode(config.assignees_mode)
  const { userIds, labels, logs, teamOnly } = await resolveAssigneeTargets(db, tenantId, targets, deps)
  const summary: TaskAssigneeSummary = { targets: labels, count: userIds.length, mode }
  if (deps.rules && userIds.length) {
    logs.push({ level: 'info', message: `Assigned to ${userIds.length.toLocaleString('en-US')} ${userIds.length === 1 ? 'person' : 'people'} (task rules decide)` })
    return { plan: { kind: 'everyone', userIds }, logs, summary }
  }
  if (teamOnly) {
    logs.push({ level: 'info', message: `Assigned to the team ${labels[0] ?? teamOnly} (${userIds.length} active member${userIds.length === 1 ? '' : 's'})` })
    return { plan: { kind: 'team', teamId: teamOnly }, logs, summary }
  }
  if (!userIds.length) {
    logs.push({ level: 'warn', message: 'Nobody on the assignee list is an active member of this workspace: the task was created unassigned' })
    return { plan: { kind: 'unassigned' }, logs, summary }
  }
  if (userIds.length === 1) return { plan: { kind: 'single', userId: userIds[0] }, logs, summary }
  logs.push({ level: 'info', message: `Assigned to ${userIds.length.toLocaleString('en-US')} people (${mode === 'everyone' ? 'everyone gets it' : 'one person claims it'})` })
  return { plan: mode === 'everyone' ? { kind: 'everyone', userIds } : { kind: 'claim', userIds }, logs, summary }
}

/** Insert rows in batches (task_assignees, notifications); the first error, if any. */
export async function insertInBatches(db: SupabaseClient, table: string, rowsToInsert: Record<string, unknown>[], size = ASSIGNEE_PAGE): Promise<{ message: string } | null> {
  for (let i = 0; i < rowsToInsert.length; i += size) {
    const batch = rowsToInsert.slice(i, i + size)
    const { error } = await (db as any).from(table).insert(batch.length === 1 ? batch[0] : batch)
    if (error) return { message: String(error.message ?? error) }
  }
  return null
}
