import type { SupabaseClient } from '@supabase/supabase-js'
import { keysetAll, keysetPages } from '@/lib/jobs/keyset-pages'

type ReviewTargetType = 'data_table' | 'data_row' | 'role' | 'form'

export interface DueRetentionReview {
  tenant_id: string
  retention_policy_id: string
  retention_policy_name: string
  policy_mode: 'review' | 'review_on_exact_date'
  review_date: string
  target_type: ReviewTargetType
  target_id: string
  asset_name: string
  applied_at?: string | null
  created_at?: string | null
}

export interface DueRetentionExecution {
  tenant_id: string
  retention_policy_id: string
  retention_policy_name: string
  policy_mode: 'purge_on' | 'purge_on_exact_date'
  action_type: 'purge'
  execution_date: string
  target_type: ReviewTargetType
  target_id: string
  asset_name: string
  applied_at?: string | null
  created_at?: string | null
}

/** A form's retention policy (PostgREST embed). */
const FORM_POLICY = 'retention_policy:retention_policies(id, name, policy_mode, duration_value, duration_unit, exact_date)'

function addInterval(baseAt: Date, value: number, unit: 'days' | 'months' | 'years') {
  const dueAt = new Date(baseAt)
  if (unit === 'days') dueAt.setDate(dueAt.getDate() + value)
  else if (unit === 'months') dueAt.setMonth(dueAt.getMonth() + value)
  else dueAt.setFullYear(dueAt.getFullYear() + value)
  return dueAt
}

function isoDay(value: Date) {
  return value.toISOString().slice(0, 10)
}

function sameOrPastDay(value: string, now: Date) {
  return value <= isoDay(now)
}

function resolveReviewDate(policy: any, appliedAt?: string | null, createdAt?: string | null) {
  if (policy?.policy_mode === 'review_on_exact_date') {
    const exact = String(policy?.exact_date ?? '').trim()
    if (!exact) return null
    return isoDay(new Date(exact))
  }
  if (policy?.policy_mode !== 'review') return null
  const base = appliedAt ?? createdAt
  if (!base || !policy?.duration_value || !policy?.duration_unit) return null
  const dueAt = addInterval(new Date(base), Number(policy.duration_value), policy.duration_unit)
  return isoDay(dueAt)
}

function resolveExecutionDate(policy: any, appliedAt?: string | null, createdAt?: string | null) {
  if (policy?.policy_mode === 'purge_on_exact_date') {
    const exact = String(policy?.exact_date ?? '').trim()
    if (!exact) return null
    return isoDay(new Date(exact))
  }
  if (policy?.policy_mode !== 'purge_on') return null
  const base = appliedAt ?? createdAt
  if (!base || !policy?.duration_value || !policy?.duration_unit) return null
  const dueAt = addInterval(new Date(base), Number(policy.duration_value), policy.duration_unit)
  return isoDay(dueAt)
}

/**
 * Every record of `table` bound to a retention policy (optionally one
 * workspace's), in id keyset pages. One unpaged select was cut at the data
 * API's 1,000 rows — by the (tenant_id, retention_policy_id) index order, so
 * past 1,000 policy-bound records the same workspaces were always the ones
 * left out and their reviews and purges never came due.
 */
function policyBound(supabase: SupabaseClient, table: string, columns: string, tenantId?: string) {
  return () => {
    const query = (supabase as any).from(table).select(columns).not('retention_policy_id', 'is', null)
    return tenantId ? query.eq('tenant_id', tenantId) : query
  }
}

/** As before paging: a table that cannot be read (e.g. a column not migrated yet) contributes nothing, and says so. */
async function allPolicyBound(supabase: SupabaseClient, table: string, columns: string, tenantId?: string): Promise<any[]> {
  try {
    return await keysetAll<any>(policyBound(supabase, table, columns, tenantId))
  } catch (error) {
    console.warn(`[retention] could not list ${table} under retention:`, (error as Error).message)
    return []
  }
}

async function eachPolicyBoundRow(supabase: SupabaseClient, tenantId: string | undefined, visit: (record: any) => void): Promise<void> {
  try {
    // Rows a page at a time: the caller keeps only the due ones (each row carries its whole `data`).
    for await (const rows of keysetPages<any>(policyBound(supabase, 'custom_table_rows', ROW_POLICY_COLUMNS, tenantId))) {
      for (const record of rows) visit(record)
    }
  } catch (error) {
    console.warn('[retention] could not list custom_table_rows under retention:', (error as Error).message)
  }
}

const ROW_POLICY_COLUMNS = 'id, tenant_id, created_at, data, retention_policy:retention_policies(id, name, policy_mode, duration_value, duration_unit, exact_date)'
const rowName = (record: any) => String(record?.data?.name ?? record?.data?.title ?? record?.data?.id ?? record.id)

export async function listDueRetentionReviews(supabase: SupabaseClient, tenantId?: string) {
  const now = new Date()
  const due: DueRetentionReview[] = []

  const [tables, roles, forms] = await Promise.all([
    allPolicyBound(supabase, 'custom_tables', 'id, tenant_id, name, created_at, retention_applied_at, retention_policy:retention_policies(id, name, policy_mode, duration_value, duration_unit, exact_date)', tenantId),
    allPolicyBound(supabase, 'roles', 'id, tenant_id, name, created_at, retention_applied_at, retention_policy:retention_policies(id, name, policy_mode, duration_value, duration_unit, exact_date)', tenantId),
    allPolicyBound(supabase, 'forms', `id, tenant_id, name, created_at, retention_applied_at, ${FORM_POLICY}`, tenantId),
  ])

  const append = (targetType: ReviewTargetType, record: any, assetName: string) => {
    const effective = {
      policy: record?.retention_policy,
      appliedAt: record?.created_at ?? null,
      createdAt: record?.created_at ?? null,
    }
    const policy = effective.policy
    if (!policy || !['review', 'review_on_exact_date'].includes(String(policy.policy_mode ?? ''))) return
    const reviewDate = resolveReviewDate(policy, effective.appliedAt, effective.createdAt)
    if (!reviewDate || !sameOrPastDay(reviewDate, now)) return
    due.push({
      tenant_id: record.tenant_id,
      retention_policy_id: policy.id,
      retention_policy_name: policy.name,
      policy_mode: policy.policy_mode,
      review_date: reviewDate,
      target_type: targetType,
      target_id: record.id,
      asset_name: assetName,
      applied_at: effective.appliedAt ?? null,
      created_at: effective.createdAt ?? null,
    })
  }

  for (const record of tables) append('data_table', record, record.name || `Table ${record.id}`)
  await eachPolicyBoundRow(supabase, tenantId, (record) => append('data_row', record, rowName(record)))
  for (const record of roles) append('role', record, record.name || `Role ${record.id}`)
  // A form's review is of the form and its submissions, due from when the policy was applied.
  for (const record of forms) append('form', { ...record, created_at: record.retention_applied_at ?? record.created_at }, record.name || `Form ${record.id}`)

  return due
}

/**
 * A form whose retention policy purges submissions: every submission created
 * before `cutoff` is due. purge_on: the policy's duration back from today
 * (each submission ages on its own); purge_on_exact_date: once the date has
 * come, everything submitted before it.
 */
export interface DueFormSubmissionPurge {
  tenant_id: string
  form_id: string
  form_name: string
  retention_policy_id: string
  retention_policy_name: string
  policy_mode: 'purge_on' | 'purge_on_exact_date'
  /** ISO timestamp: submissions created before it are purged. */
  cutoff: string
  /** The form is on legal hold: listed so the job can report it, never purged. */
  legal_hold: boolean
}

/** `now` minus the interval, in UTC (the server's time zone and DST never shift the cut-off). */
function subtractInterval(now: Date, value: number, unit: 'days' | 'months' | 'years') {
  const at = new Date(now)
  if (unit === 'days') at.setUTCDate(at.getUTCDate() - value)
  else if (unit === 'months') at.setUTCMonth(at.getUTCMonth() - value)
  else at.setUTCFullYear(at.getUTCFullYear() - value)
  return at
}

export function formSubmissionCutoff(policy: any, now = new Date()): string | null {
  if (policy?.policy_mode === 'purge_on_exact_date') {
    const exact = String(policy?.exact_date ?? '').trim()
    if (!exact) return null
    const at = new Date(exact)
    if (Number.isNaN(at.getTime()) || !sameOrPastDay(isoDay(at), now)) return null
    return at.toISOString()
  }
  if (policy?.policy_mode !== 'purge_on' || !policy?.duration_value || !policy?.duration_unit) return null
  return subtractInterval(now, Number(policy.duration_value), policy.duration_unit).toISOString()
}

export async function listDueFormSubmissionPurges(supabase: SupabaseClient, tenantId?: string, now = new Date()): Promise<DueFormSubmissionPurge[]> {
  let data: any[]
  try {
    data = await keysetAll<any>(policyBound(supabase, 'forms', `id, tenant_id, name, legal_hold, ${FORM_POLICY}`, tenantId))
  } catch (error) {
    throw new Error(`Could not list forms under retention: ${(error as Error).message}`)
  }
  const due: DueFormSubmissionPurge[] = []
  for (const form of data) {
    const policy = form.retention_policy
    if (!policy || !['purge_on', 'purge_on_exact_date'].includes(String(policy.policy_mode ?? ''))) continue
    const cutoff = formSubmissionCutoff(policy, now)
    if (!cutoff) continue
    due.push({
      tenant_id: form.tenant_id, form_id: form.id, form_name: form.name || `Form ${form.id}`,
      retention_policy_id: policy.id, retention_policy_name: policy.name, policy_mode: policy.policy_mode,
      cutoff, legal_hold: Boolean(form.legal_hold),
    })
  }
  return due
}

export async function listDueRetentionExecutions(supabase: SupabaseClient, tenantId?: string) {
  const now = new Date()
  const due: DueRetentionExecution[] = []

  const tables = await allPolicyBound(supabase, 'custom_tables', 'id, tenant_id, name, created_at, retention_applied_at, retention_policy:retention_policies(id, name, policy_mode, duration_value, duration_unit, exact_date)', tenantId)

  const append = (targetType: ReviewTargetType, record: any, assetName: string) => {
    const effective = {
      policy: record?.retention_policy,
      appliedAt: record?.created_at ?? null,
      createdAt: record?.created_at ?? null,
    }
    const policy = effective.policy
    if (!policy || !['purge_on', 'purge_on_exact_date'].includes(String(policy.policy_mode ?? ''))) return
    const executionDate = resolveExecutionDate(policy, effective.appliedAt, effective.createdAt)
    if (!executionDate || !sameOrPastDay(executionDate, now)) return
    due.push({
      tenant_id: record.tenant_id,
      retention_policy_id: policy.id,
      retention_policy_name: policy.name,
      policy_mode: policy.policy_mode,
      action_type: 'purge',
      execution_date: executionDate,
      target_type: targetType,
      target_id: record.id,
      asset_name: assetName,
      applied_at: effective.appliedAt ?? null,
      created_at: effective.createdAt ?? null,
    })
  }

  for (const record of tables) append('data_table', record, record.name || `Table ${record.id}`)
  await eachPolicyBoundRow(supabase, tenantId, (record) => append('data_row', record, rowName(record)))

  return due
}

export async function ensureRetentionReviewEvent(supabase: SupabaseClient, review: DueRetentionReview) {
  const payload = {
    tenant_id: review.tenant_id,
    retention_policy_id: review.retention_policy_id,
    target_type: review.target_type,
    target_id: review.target_id,
    review_date: review.review_date,
    asset_name: review.asset_name,
    metadata: {
      retention_policy_name: review.retention_policy_name,
      policy_mode: review.policy_mode,
      applied_at: review.applied_at ?? null,
      created_at: review.created_at ?? null,
    },
  }

  const { data, error } = await (supabase as any)
    .from('retention_review_events')
    .upsert(payload, { onConflict: 'tenant_id,retention_policy_id,target_type,target_id,review_date' })
    .select('*')
    .single()

  if (error || !data) throw new Error(error?.message ?? 'Failed to upsert retention review event')
  return data
}

export async function createRetentionExecutionEvent(supabase: SupabaseClient, execution: DueRetentionExecution, extra: Record<string, unknown> = {}) {
  const { data, error } = await (supabase as any)
    .from('retention_execution_events')
    .insert({
      tenant_id: execution.tenant_id,
      retention_policy_id: execution.retention_policy_id,
      action_type: execution.action_type,
      target_type: execution.target_type,
      target_id: execution.target_id,
      executed_at: new Date().toISOString(),
      asset_name: execution.asset_name,
      result_status: 'completed',
      metadata: {
        retention_policy_name: execution.retention_policy_name,
        policy_mode: execution.policy_mode,
        execution_date: execution.execution_date,
        applied_at: execution.applied_at ?? null,
        created_at: execution.created_at ?? null,
        ...extra,
      },
    })
    .select('*')
    .single()

  if (error || !data) throw new Error(error?.message ?? 'Failed to create retention execution event')
  return data
}

export async function findRetentionExecutionEvent(supabase: SupabaseClient, execution: DueRetentionExecution) {
  const { data } = await (supabase as any)
    .from('retention_execution_events')
    .select('*')
    .eq('tenant_id', execution.tenant_id)
    .eq('retention_policy_id', execution.retention_policy_id)
    .eq('action_type', execution.action_type)
    .eq('target_type', execution.target_type)
    .eq('target_id', execution.target_id)
    .order('executed_at', { ascending: false, nullsFirst: false })
    .limit(1)

  return (data ?? [])[0] ?? null
}

export async function listTenantAdminUserIds(supabase: SupabaseClient, tenantId: string) {
  const ids = new Set<string>()

  const { data: roleAssignments } = await (supabase as any)
    .from('user_roles')
    .select('user_id, role:roles(slug, is_system, name)')
    .eq('tenant_id', tenantId)

  for (const assignment of roleAssignments ?? []) {
    const slug = String((assignment as any).role?.slug ?? '').toLowerCase()
    const name = String((assignment as any).role?.name ?? '').toLowerCase()
    if (slug === 'owner' || slug === 'admin' || name === 'owner' || name === 'admin') {
      ids.add(assignment.user_id)
    }
  }

  const { data: users } = await (supabase as any)
    .from('users')
    .select('id, role')
    .eq('tenant_id', tenantId)
    .in('role', ['owner', 'admin'])

  for (const user of users ?? []) {
    ids.add(user.id)
  }

  return [...ids]
}
