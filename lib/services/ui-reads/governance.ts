import { z } from 'zod'
import { getDb } from '../context'
import { loadGovernanceData } from '@/lib/governance-data'
import { RETENTION_APPLIES_TO } from '@/lib/retention-policy-api'
import { OBJECT_PERMISSION_META, type ObjectPermissionType } from '@/lib/object-permission-types'
import { getFormGovernance, listFormGovernance } from '../form-governance'
import { check, defineRead, id, NO_ARGS, type UiRead } from './define'
import { canAccessObject } from '../object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows as the browser read them */

/**
 * Governance: the settings page, object-permission pickers and overview
 * (workflows, data tables, forms, agents, integrations), retention-policy
 * picker, forms' retention and legal hold, and asset dependency scans
 * (integrations, references, data tables).
 */

interface Dep { id: string; name: string }
export interface AssetDeps {
  workflows: Dep[]
  tables: Dep[]
  references: Dep[]
  integrations: Dep[]
  tasks: number
  submissions: number
  runs: number
}

/** Object types listed in the governance permissions overview (reports and API keys are managed on their own pages). */
const OVERVIEW_TYPES = ['workflow', 'data_table', 'form', 'agent', 'integration'] as const satisfies readonly ObjectPermissionType[]

const emptyDeps = (): AssetDeps => ({ workflows: [], tables: [], references: [], integrations: [], tasks: 0, submissions: 0, runs: 0 })

/** PostgREST quoted filter value (reserved characters and double quotes escaped). */
function quotedFilterValue(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Config values matched per query (keeps the filter URL short). */
const WORKFLOWS_USING_CHUNK = 20

/**
 * Workflows with a node whose config has one of `keys` equal to one of
 * `values` (e.g. referenceId / reference_id = a reference id). A JSON
 * containment filter (`nodes @> [{"config":{key:value}}]`) evaluated by the
 * database: names come back, never every workflow's nodes (the old scan read
 * them all and was cut at 1,000 workflows; pen test SC-F9). RLS applies.
 */
export async function workflowsUsing(db: any, keys: string[], values: string[]): Promise<Dep[]> {
  const ids = [...new Set(values.filter(Boolean))]
  if (!ids.length || !keys.length) return []
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += WORKFLOWS_USING_CHUNK) chunks.push(ids.slice(i, i + WORKFLOWS_USING_CHUNK))
  const pages = await Promise.all(chunks.map(async (chunk) => {
    const filter = keys.flatMap((key) => chunk.map((value) => `nodes.cs.${quotedFilterValue(JSON.stringify([{ config: { [key]: value } }]))}`)).join(',')
    const { data, error } = await db.from('workflows').select('id, name').or(filter)
    if (error) throw new Error(error.message)
    return (data ?? []) as Dep[]
  }))
  const seen = new Set<string>()
  const out: Dep[] = []
  for (const wf of pages.flat()) {
    if (seen.has(wf.id)) continue
    seen.add(wf.id)
    out.push({ id: wf.id, name: wf.name })
  }
  return out
}

/** Node config keys naming an integration reference / a data table. */
const REFERENCE_KEYS = ['referenceId', 'reference_id']
const TABLE_KEYS = ['tableId', 'table_id']

const tenantArgs = z.object({ tenantId: id })

/** Retention policy scopes (retention_policies.applies_to values). */
const retentionScope = z.enum(RETENTION_APPLIES_TO)

export const reads = {
  /** Settings → Governance: roles, users with role assignments, retention policies, audit log. */
  'governance.settingsPage': defineRead({
    args: tenantArgs,
    perm: 'team.change_roles',
    run: async (ctx, { tenantId }) => loadGovernanceData(getDb(ctx) as any, tenantId),
  }),

  // Grantee pickers for object permissions. ObjectPermissions is embedded in
  // many designers, so these are ungated: RLS is the boundary.
  'governance.roleOptions': defineRead({
    args: tenantArgs,
    run: async (ctx, { tenantId }) => {
      const { data } = await (getDb(ctx) as any).from('roles').select('id, name, slug').eq('tenant_id', tenantId).order('name')
      return (data ?? []) as { id: string; name: string; slug: string }[]
    },
  }),

  'governance.teamOptions': defineRead({
    args: tenantArgs,
    run: async (ctx, { tenantId }) => {
      const { data } = await (getDb(ctx) as any).from('teams').select('id, name').eq('tenant_id', tenantId).order('name')
      return (data ?? []) as { id: string; name: string }[]
    },
  }),

  'governance.userOptions': defineRead({
    args: tenantArgs,
    run: async (ctx, { tenantId }) => {
      const { data } = await (getDb(ctx) as any).from('users').select('id, display_name, email')
        .eq('tenant_id', tenantId).is('deleted_at', null).order('display_name')
      return (data ?? []) as { id: string; display_name: string; email: string }[]
    },
  }),

  /** Every permissionable object in the tenant (governance overview). */
  'governance.permissionObjects': defineRead({
    args: tenantArgs,
    perm: 'team.change_roles',
    run: async (ctx, { tenantId }) => {
      const db = getDb(ctx) as any
      const lists = await Promise.all(OVERVIEW_TYPES.map((type) =>
        db.from(OBJECT_PERMISSION_META[type].table).select(type === 'form' ? 'id, name, available_in_menu' : 'id, name').eq('tenant_id', tenantId).order('name'),
      )) as Array<{ data: { id: string; name: string; available_in_menu?: boolean }[] | null }>
      const results: { type: ObjectPermissionType; id: string; name: string; href: string; in_menu?: boolean }[] = []
      OVERVIEW_TYPES.forEach((type, index) => lists[index].data?.forEach((row) =>
        results.push({ type, id: row.id, name: row.name, href: OBJECT_PERMISSION_META[type].href(row.id), ...(type === 'form' ? { in_menu: row.available_in_menu === true } : {}) })))
      return results
    },
  }),

  /** Objects that have any permission rows (deduplicated here). */
  'governance.restrictedObjects': defineRead({
    args: NO_ARGS,
    perm: 'team.change_roles',
    run: async (ctx) => {
      // A creator's share (scope_share, Personal builder) doesn't restrict; before that column exists every grant does.
      let { data, error } = await (getDb(ctx) as any).from('object_permissions').select('object_type, object_id, scope_share')
      if (error && /scope_share/.test(String(error.message ?? ''))) ({ data } = await (getDb(ctx) as any).from('object_permissions').select('object_type, object_id'))
      const seen = new Set<string>()
      return ((data ?? []) as { object_type: string; object_id: string; scope_share?: boolean }[]).filter((d) => {
        if (d.scope_share === true) return false
        const key = `${d.object_type}:${d.object_id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }).map(({ object_type, object_id }) => ({ object_type, object_id }))
    },
  }),

  /** Retention policies that apply to a scope (data table, row, role, form pickers). */
  'governance.retentionPolicies': defineRead({
    args: z.object({ scope: retentionScope }),
    perm: ['data.view', 'forms.view', 'team.change_roles'],
    run: async (ctx, { scope }) => {
      const data = check(await (getDb(ctx) as any).from('retention_policies')
        .select('id, name, description, policy_mode, duration_value, duration_unit, exact_date, applies_to')
        .order('name')) as Array<{ applies_to?: string[] | null } & Record<string, any>> | null
      return (data ?? []).filter((policy) => (policy.applies_to ?? []).includes(scope)) as any[]
    },
  }),

  /** Every form with its retention policy and legal hold (Settings → Governance → Retention). */
  'governance.formRetention': defineRead({
    args: NO_ARGS,
    perm: 'team.change_roles',
    run: async (ctx) => listFormGovernance(ctx),
  }),

  /** One form's retention policy, legal hold and submission count (the form's Details). */
  'governance.form': defineRead({
    args: z.object({ formId: id }),
    perm: 'forms.view',
    run: async (ctx, { formId }) => getFormGovernance(ctx, formId),
  }),

  /** An integration's references and the workflows that call them. */
  'governance.integrationDependencies': defineRead({
    args: z.object({ integrationId: id }),
    perm: 'integrations.view',
    run: async (ctx, { integrationId }) => {
      const db = getDb(ctx) as any
      const deps = emptyDeps()
      // Restricted integrations the caller can't see: nothing (security trimming).
      if (!(await canAccessObject(ctx, 'integration', integrationId))) return deps
      const { data: refs } = await db.from('integration_references').select('id, name').eq('integration_id', integrationId)
      deps.references = ((refs ?? []) as Dep[]).map(({ id, name }) => ({ id, name }))
      const refIds = deps.references.map((r) => r.id)
      if (refIds.length > 0) {
        deps.workflows = await workflowsUsing(db, REFERENCE_KEYS, refIds)
      }
      return deps
    },
  }),

  /** Workflows that call an integration reference. */
  'governance.referenceDependencies': defineRead({
    args: z.object({ referenceId: id }),
    perm: 'integrations.view',
    run: async (ctx, { referenceId }) => {
      const deps = emptyDeps()
      const { data: ref } = await (getDb(ctx) as any).from('integration_references').select('integration_id').eq('id', referenceId).maybeSingle()
      if (!ref || !(await canAccessObject(ctx, 'integration', ref.integration_id))) return deps
      deps.workflows = await workflowsUsing(getDb(ctx), REFERENCE_KEYS, [referenceId])
      return deps
    },
  }),

  /** A data table's row count and the workflows that use it. */
  'governance.tableDependencies': defineRead({
    args: z.object({ tableId: id }),
    perm: 'data.view',
    run: async (ctx, { tableId }) => {
      const db = getDb(ctx) as any
      const deps = emptyDeps()
      if (!(await canAccessObject(ctx, 'data_table', tableId))) return deps
      const [{ count }, workflows] = await Promise.all([
        db.from('custom_table_rows').select('id', { count: 'exact', head: true }).eq('table_id', tableId),
        workflowsUsing(db, TABLE_KEYS, [tableId]),
      ])
      deps.submissions = count ?? 0 // reusing submissions as "rows"
      deps.workflows = workflows
      return deps
    },
  }),
} satisfies Record<string, UiRead<any, any>>
