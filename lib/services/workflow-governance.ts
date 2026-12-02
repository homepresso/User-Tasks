/**
 * Governance workflow steps: "Add User to Role", "Remove from Role" and the
 * write operations of "Retention Policies". The engine runs them on the
 * service-role client, so who may build and run them is decided here
 * (security review 2026-11-29 finding 2: a Manager without
 * team.change_roles could publish and run a workflow that made them Owner).
 *
 *  - Publish: a workflow containing governance steps is published only by
 *    someone who holds each step's permission (team.change_roles for role
 *    steps, settings.edit for retention changes) — the UI, REST, MCP, the
 *    Agent, packages and extension pages all publish through
 *    publishWorkflow / the designer's publish action.
 *  - Run: the person who published the running version must STILL hold the
 *    permission, be an active member, and hold every permission of the role
 *    being granted or removed. Test runs (draft content) check the person
 *    testing; runs the in-app Agent started (directly or through a
 *    sub-workflow) check the person the Agent acted for too, so the Agent can
 *    never do more than that person. People who merely start a published
 *    workflow (a form, a button, an approval) are covered by the publisher.
 *  - Never through a workflow: the Owner role (granted or removed).
 *
 * Mirrors the in-app Agent's admin guards (lib/assistants/tools/admin.ts:
 * never the Owner role, never permissions you lack) and the UserTasks
 * Instance step's publisher check (lib/services/instance-admin/workflow-step.ts).
 */

import { expandPermissions } from '@/lib/permissions'
import { ServiceError, hasPerm, type ServiceContext } from './context'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

/** The permission each governance step needs (role steps). */
export const GOVERNANCE_STEP_PERMISSIONS: Readonly<Record<string, string>> = {
  add_user_to_role: 'team.change_roles',
  remove_user_from_role: 'team.change_roles',
}

/** Retention Policies operations that change something (the REST API needs settings.edit for them). */
const RETENTION_WRITE_OPERATIONS = new Set(['create_policy', 'delete_policy', 'assign_policy'])
export const RETENTION_WRITE_PERMISSION = 'settings.edit'

export interface GovernanceStep {
  id: string
  label: string
  type: string
  permission: string
}

/** The governance steps of a workflow graph, with the permission each needs. */
export function governanceSteps(nodes: unknown): GovernanceStep[] {
  if (!Array.isArray(nodes)) return []
  const out: GovernanceStep[] = []
  for (const node of nodes as any[]) {
    const type = typeof node?.type === 'string' ? node.type : ''
    let permission = GOVERNANCE_STEP_PERMISSIONS[type]
    if (!permission && type === 'retention_policies') {
      const operation = String(node?.config?.operation ?? 'list_policies')
      // An operation chosen at run time ({{…}}) counts as a change.
      if (RETENTION_WRITE_OPERATIONS.has(operation) || operation.includes('{{')) permission = RETENTION_WRITE_PERMISSION
    }
    if (permission) out.push({ id: String(node?.id ?? ''), label: String(node?.label ?? type), type, permission })
  }
  return out
}

const PERMISSION_LABELS: Record<string, string> = {
  'team.change_roles': 'Change roles (team.change_roles)',
  'settings.edit': 'Edit settings (settings.edit)',
}

/** Why `permissions` may not publish these nodes (null: they may). `null` permissions = internal job (all). */
export function governancePublishBlock(permissions: ReadonlySet<string> | null, nodes: unknown): string | null {
  if (permissions === null) return null
  const held = new Set(expandPermissions(permissions))
  const missing = governanceSteps(nodes).filter((step) => !held.has(step.permission))
  if (!missing.length) return null
  const perms = [...new Set(missing.map((s) => PERMISSION_LABELS[s.permission] ?? s.permission))]
  const steps = missing.slice(0, 5).map((s) => `“${s.label}”`).join(', ')
  return `This workflow has governance steps (${steps}) that change who can do what in the workspace. Publishing it needs the ${perms.join(' and ')} permission${perms.length > 1 ? 's' : ''}, which you don't have. Ask an admin to publish it.`
}

/** Throw 403 unless the context may publish these nodes (publishWorkflow, agent re-pins). */
export function assertGovernancePublishable(ctx: ServiceContext, nodes: unknown): void {
  const steps = governanceSteps(nodes)
  if (!steps.length || steps.every((s) => hasPerm(ctx, s.permission))) return
  throw ServiceError.forbidden(governancePublishBlock(ctx.permissions, nodes) ?? 'Forbidden')
}

/** The Owner role (system role with slug owner). */
export function isOwnerRoleRow(role: { slug?: string | null; is_system?: boolean | null } | null | undefined): boolean {
  return Boolean(role && role.is_system && role.slug === 'owner')
}

/** How runs started by the in-app Agent or a test are checked: the starter is the one acting. */
const STARTER_CHECKED_VIA = new Set(['agent', 'test'])

export interface GovernanceRunCheck {
  /** Service-role client. */
  db: any
  tenantId: string
  runId: string | null | undefined
  isTest: boolean
  /** Test runs: the person testing (trusted start options; the run row has no started_by for tests). */
  testerId?: string | null
  nodeType: string
  /** Retention operations: the permission is settings.edit; role steps: team.change_roles. */
  permission: string
  /** Role steps: the role being granted / removed (with its permissions). */
  role?: { id: string; name?: string | null; slug?: string | null; is_system?: boolean | null; permissions?: string[] | null } | null
  /**
   * The root run's started_via when this run is a sub-workflow (verified by
   * the caller; null when unknown). Agent / test roots check the starter.
   */
  rootVia?: string | null
}

async function memberPermissionsFor(db: any, tenantId: string, userId: string): Promise<Set<string> | null> {
  const [{ data: membership }, { data: roles }] = await Promise.all([
    db.from('user_memberships').select('user_id, is_active').eq('tenant_id', tenantId).eq('user_id', userId).maybeSingle(),
    db.from('user_roles').select('role_id, role:roles(permissions)').eq('tenant_id', tenantId).eq('user_id', userId),
  ])
  if (!membership || membership.is_active === false) return null
  const out = new Set<string>()
  for (const row of roles ?? []) {
    const list = Array.isArray(row?.role) ? row.role : row?.role ? [row.role] : []
    for (const role of list) for (const p of role?.permissions ?? []) out.add(String(p))
  }
  return new Set(expandPermissions(out))
}

const STEP_NAME: Record<string, string> = {
  add_user_to_role: 'Add User to Role',
  remove_user_from_role: 'Remove from Role',
  retention_policies: 'Retention Policies',
}

/**
 * Throws (the step fails, the workflow's error handling decides what next)
 * unless the run may perform this governance step. See the header.
 */
export async function assertGovernanceStepAllowed(input: GovernanceRunCheck): Promise<void> {
  const step = STEP_NAME[input.nodeType] ?? 'This governance step'
  const role = input.role ?? null
  if (role && isOwnerRoleRow(role)) {
    throw ServiceError.forbidden(`${step}: the Owner role can't be granted or removed by a workflow. An owner changes it on the Team page.`)
  }
  if (!input.runId) throw ServiceError.forbidden(`${step} needs a saved run`)
  const { data: run } = await input.db.from('workflow_runs')
    .select('id, tenant_id, started_by, started_via, version_id').eq('id', input.runId).maybeSingle()
  if (!run || String(run.tenant_id) !== input.tenantId) throw ServiceError.forbidden(`${step}: the run was not found`)

  const via = String(run.started_via ?? '')
  const checks: Array<{ userId: string; who: string }> = []
  if (input.isTest || via === 'test' || !run.version_id) {
    // Draft content: the person testing (or running the unpublished draft) must hold the permission themselves.
    const tester = input.testerId || run.started_by
    if (!tester) throw ServiceError.forbidden(`${step} runs in a test only for a signed-in person who may make the change: publish the workflow instead`)
    checks.push({ userId: String(tester), who: 'the person testing this workflow' })
  } else {
    const { data: version } = await input.db.from('workflow_versions')
      .select('published_by').eq('id', run.version_id).eq('tenant_id', input.tenantId).maybeSingle()
    if (!version?.published_by) throw ServiceError.forbidden(`${step}: the running version has no publisher on record, so nobody vouches for this change. Publish the workflow again.`)
    checks.push({ userId: String(version.published_by), who: 'the person who published this workflow' })
    // Sub-workflows and runs a data-table event started act for their chain's root (an Agent run stays one).
    const starterVia = via === 'subworkflow' || (via === 'data_table' && input.rootVia) ? String(input.rootVia ?? '') : via
    if (STARTER_CHECKED_VIA.has(starterVia) || (via === 'subworkflow' && !input.rootVia)) {
      if (!run.started_by) throw ServiceError.forbidden(`${step}: this run was started for nobody in particular, so the change is refused`)
      if (String(run.started_by) !== String(version.published_by)) {
        checks.push({ userId: String(run.started_by), who: starterVia === 'agent' ? 'the person the Agent is acting for' : 'the person who started this run' })
      }
    }
  }

  for (const check of checks) {
    const perms = await memberPermissionsFor(input.db, input.tenantId, check.userId)
    if (!perms) throw ServiceError.forbidden(`${step}: ${check.who} is no longer an active member of this workspace`)
    if (!perms.has(input.permission)) {
      throw ServiceError.forbidden(`${step}: ${check.who} doesn't have the ${PERMISSION_LABELS[input.permission] ?? input.permission} permission, so the workflow can't make this change`)
    }
    if (role) {
      const beyond = (role.permissions ?? []).map(String).filter((p) => !perms.has(p))
      if (beyond.length) {
        throw ServiceError.forbidden(`${step}: the role “${role.name ?? role.slug ?? role.id}” has permissions ${check.who} doesn't hold (${beyond.slice(0, 5).join(', ')}${beyond.length > 5 ? '…' : ''}), so a workflow can't grant or remove it`)
      }
    }
  }
}
