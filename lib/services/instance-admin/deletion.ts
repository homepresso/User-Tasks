import { invalidateCredentialCache } from '@/lib/api-auth-cache'
import { listTenantEntitlements } from '@/lib/licensing/admin'
import { getStorageProvider } from '@/lib/providers/storage'
import { ServiceError } from '../context'
import { instanceDb, isInstanceAdminUser, type InstanceAdmin } from './access'
import { revokeSessions } from './auth-state'

/**
 * Deleting workspaces and people for instance admins (Cloud admin 1.2.0,
 * migration 20270213100000_workspace_deletion.sql).
 *
 * Workspace: schedule → SUSPENDED (tenants.deleted_at set: nobody can enter
 * it, row level security hides it, API keys answer 403, queued jobs wait)
 * → purged after the grace period (default 30 days, at least 7) by the
 * `workspace-purge` job, or now ("Purge now"). Restore before then undoes
 * the suspension. The purge deletes every row with the workspace's
 * tenant_id in batches (purge_tenant_step), its stored files (tenant
 * prefixes), the people whose only workspace it was, and the workspace row.
 *
 * Force delete skips the grace period and the paid / legal hold checks and
 * finishes a stuck purge. Never, forced or not: the workspace the call
 * comes from (where the Cloud admin app runs). Being a member of a
 * workspace does not protect it; its members move to another workspace of
 * theirs (an instance admin with no other workspace stops the purge).
 *
 * Person: remove from one workspace (memberships, roles, their API
 * keys there), or delete everywhere (delete_user_account: the account and
 * profile go; references that would block it are cleared, else the profile
 * is kept as "Deleted user" with no personal data). Never yourself or an
 * instance admin; not the last owner of a workspace unless forced.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped service-role rows */

const DAY = 86_400_000
export const DELETION_GRACE_DAYS = { default: 30, min: 7, max: 90 } as const
const MIGRATION = '20270213100000_workspace_deletion.sql'
const MISSING = /does not exist|schema cache|could not find|column .* of relation/i

export class DeletionUnavailable extends ServiceError {
  constructor() {
    super('internal', `Deleting workspaces and people needs migration ${MIGRATION}`, { status: 503 })
  }
}

function missing(error: any): boolean {
  return Boolean(error) && (MISSING.test(String(error.message ?? '')) || ['42P01', '42703', '42883', 'PGRST202', 'PGRST204', 'PGRST205'].includes(error.code))
}

export interface WorkspaceRow {
  id: string
  name: string
  slug: string
  deleted_at: string | null
  purge_after: string | null
  purge_status: string | null
  deletion_reason: string | null
  deletion_requested_by: string | null
  purge_detail: Record<string, unknown> | null
}

/** A workspace whether suspended or not (null when there is none). */
export async function loadWorkspaceAnyState(tenantId: string): Promise<WorkspaceRow | null> {
  const { data, error } = await (instanceDb() as any).from('tenants')
    .select('id, name, slug, deleted_at, purge_after, purge_status, deletion_reason, deletion_requested_by, purge_detail').eq('id', tenantId).maybeSingle()
  if (error) {
    if (missing(error)) throw new DeletionUnavailable()
    throw new Error(`tenants: ${error.message}`)
  }
  return data ?? null
}

/* ── Guards ───────────────────────────────────────────────────────────── */

/**
 * Workspaces that are never deleted from here, forced or not: the workspace
 * the call comes from (the Cloud admin app's own workspace).
 */
export async function protectedWorkspaces(admin: InstanceAdmin, callerTenantId: string | null | undefined): Promise<Set<string>> {
  // Being a member (home or current workspace) does not protect a workspace: instance admins may delete any.
  // Members, the admin included, move to another workspace of theirs when it is scheduled.
  void admin
  return new Set(callerTenantId ? [callerTenantId] : [])
}

/** Why a workspace may not be deleted without an override (paid licences, legal holds). */
export async function deletionBlockers(tenantId: string): Promise<{ paid: string[]; legalHolds: number }> {
  const db = instanceDb() as any
  const [entitlements, holds] = await Promise.all([
    listTenantEntitlements({ tenantId }).catch(() => [] as any[]),
    db.from('forms').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('legal_hold', true),
  ])
  const now = Date.now()
  const paid = (entitlements as any[])
    .filter((e) => e.status === 'active' && e.source !== 'trial' && (!e.ends_at || new Date(e.ends_at).getTime() > now))
    .map((e) => String(e.extension_id))
  return { paid, legalHolds: holds.error ? 0 : Number(holds.count ?? 0) }
}

/* ── Workspace: schedule, restore, purge ──────────────────────────────── */

/** Another active, not suspended workspace of this person (oldest membership first), or null. */
async function otherActiveWorkspace(userId: string, excludeTenantId: string): Promise<string | null> {
  const db = instanceDb() as any
  const { data } = await db.from('user_memberships').select('tenant_id').eq('user_id', userId).eq('is_active', true).neq('tenant_id', excludeTenantId).limit(50)
  const ids = [...new Set(((data ?? []) as any[]).map((m) => m.tenant_id))]
  if (!ids.length) return null
  const { data: live } = await db.from('tenants').select('id').in('id', ids).is('deleted_at', null)
  const ok = new Set(((live ?? []) as any[]).map((t) => t.id))
  return ids.find((id) => ok.has(id)) ?? null
}

/**
 * Members leave a workspace that is being suspended: whoever belongs to
 * another workspace gets it as home and current workspace (many row level
 * security policies read the home workspace directly); whoever belongs only
 * here is signed out everywhere (the app gives them no workspace to enter).
 */
async function moveMembersAway(tenantId: string): Promise<{ moved: number; signedOut: number }> {
  const db = instanceDb() as any
  const [{ data: home }, { data: current }] = await Promise.all([
    db.from('users').select('id').eq('tenant_id', tenantId).limit(5000),
    db.from('users').select('id').eq('current_tenant_id', tenantId).limit(5000),
  ])
  const homeIds = new Set(((home ?? []) as any[]).map((u) => u.id))
  const ids = [...new Set([...homeIds, ...((current ?? []) as any[]).map((u) => u.id)])]
  let moved = 0
  let signedOut = 0
  for (const id of ids) {
    const next = await otherActiveWorkspace(id, tenantId)
    const patch: Record<string, string | null> = { current_tenant_id: next }
    if (next && homeIds.has(id)) patch.tenant_id = next
    const { error } = await db.from('users').update(patch).eq('id', id)
    if (!error && next) moved++
    if (!next) { await revokeSessions(id).catch(() => null); signedOut++ }
  }
  return { moved, signedOut }
}

export async function scheduleWorkspaceDeletion(tenantId: string, input: { graceDays: number; reason: string; by: string }): Promise<WorkspaceRow & { purge_after: string }> {
  const days = Math.max(DELETION_GRACE_DAYS.min, Math.min(DELETION_GRACE_DAYS.max, Math.round(input.graceDays)))
  const now = new Date()
  const purgeAfter = new Date(now.getTime() + days * DAY).toISOString()
  const { data, error } = await (instanceDb() as any).from('tenants').update({
    deleted_at: now.toISOString(), deletion_scheduled_at: now.toISOString(), purge_after: purgeAfter, purge_status: 'scheduled',
    deletion_reason: input.reason.slice(0, 1000), deletion_requested_by: input.by, purge_detail: {},
  }).eq('id', tenantId).is('deleted_at', null).select('id, name, slug, deleted_at, purge_after, purge_status, deletion_reason, deletion_requested_by, purge_detail').maybeSingle()
  if (error) {
    if (missing(error)) throw new DeletionUnavailable()
    throw new Error(`tenants: ${error.message}`)
  }
  if (!data) throw ServiceError.conflict('The workspace is already scheduled for deletion')
  await moveMembersAway(tenantId)
  await invalidateCredentialCache()
  return data
}

export async function restoreWorkspace(tenantId: string): Promise<void> {
  const { error } = await (instanceDb() as any).from('tenants').update({
    deleted_at: null, deletion_scheduled_at: null, purge_after: null, purge_status: null, deletion_reason: null, deletion_requested_by: null, purge_detail: {},
  }).eq('id', tenantId)
  if (error) {
    if (missing(error)) throw new DeletionUnavailable()
    throw new Error(`tenants: ${error.message}`)
  }
  await invalidateCredentialCache()
}

/** Storage prefixes that belong to one workspace (lib/storage/buckets.ts). */
export function workspaceStoragePrefixes(tenantId: string): Array<{ bucket: string; prefix: string }> {
  return [
    { bucket: 'task-files', prefix: `workflow-files/${tenantId}/` },
    { bucket: 'task-files', prefix: `agent-knowledge/${tenantId}/` },
    { bucket: 'task-files-private', prefix: `workflow-files/${tenantId}/` },
    { bucket: 'task-files-private', prefix: `agent-knowledge/${tenantId}/` },
    { bucket: 'logos', prefix: `${tenantId}/` },
    { bucket: 'brand-fonts', prefix: `${tenantId}/` },
    { bucket: 'job-results', prefix: `${tenantId}/` },
    { bucket: 'form-files', prefix: `${tenantId}/` },
  ]
}

async function purgeStorage(tenantId: string, deadline: number): Promise<{ files: number; done: boolean }> {
  let files = 0
  let storage
  try { storage = await getStorageProvider() } catch { return { files, done: true } }
  for (const { bucket, prefix } of workspaceStoragePrefixes(tenantId)) {
    let cursor: string | null = null
    do {
      if (Date.now() > deadline) return { files, done: false }
      let page
      try { page = await storage.list(bucket, prefix, { limit: 1000, cursor }) } catch { break }
      const keys = page.objects.map((o: any) => o.key).filter((k: string) => k.startsWith(prefix))
      if (keys.length) { await storage.delete(bucket, keys).catch(() => undefined); files += keys.length }
      cursor = page.cursor
    } while (cursor)
  }
  return { files, done: true }
}

export interface PurgeOutcome {
  done: boolean
  rows: number
  files: number
  people_deleted: number
  people_anonymised: number
  moved: number
  error?: string
}

/**
 * Purge a suspended workspace within `budgetMs`: stored files, rows, then
 * people whose only workspace it was, then the workspace. Resumable: call
 * again when `done` is false (the purge job does).
 */
export async function purgeWorkspace(tenantId: string, options: { budgetMs?: number; protect?: Set<string> } = {}): Promise<PurgeOutcome> {
  const deadline = Date.now() + Math.max(5_000, options.budgetMs ?? 50_000)
  const db = instanceDb() as any
  const out: PurgeOutcome = { done: false, rows: 0, files: 0, people_deleted: 0, people_anonymised: 0, moved: 0 }
  const row = await loadWorkspaceAnyState(tenantId)
  if (!row) return { ...out, done: true }
  if (!row.deleted_at) throw ServiceError.conflict('Schedule the workspace for deletion first')
  if (options.protect?.has(tenantId)) throw ServiceError.forbidden('This workspace cannot be deleted from here')

  const storage = await purgeStorage(tenantId, deadline - 10_000)
  out.files = storage.files
  if (!storage.done) return out

  let stalled = 0
  while (Date.now() < deadline - 2_000) {
    const { data, error } = await db.rpc('purge_tenant_step', { p_tenant_id: tenantId, p_budget_ms: Math.min(5_000, deadline - Date.now() - 1_000), p_batch: 5000 })
    if (error) {
      if (missing(error)) throw new DeletionUnavailable()
      await markFailed(tenantId, error.message)
      return { ...out, error: error.message }
    }
    const step = (data ?? {}) as any
    out.rows += Number(step.deleted ?? 0)
    out.moved += Number(step.moved ?? 0)
    if (step.done) return { ...out, done: true }
    const people: string[] = Array.isArray(step.people) ? step.people : []
    if (people.length) {
      let progress = 0
      for (const id of people) {
        if (await isInstanceAdminUser(id).then((r) => r.ok, () => false)) {
          await markFailed(tenantId, 'An instance admin has this as their only workspace: move them first')
          return { ...out, error: 'An instance admin has this as their only workspace' }
        }
        const r = await deleteAccount(id)
        if (r === 'deleted') { out.people_deleted++; progress++ } else if (r === 'anonymised') out.people_anonymised++
      }
      if (!progress) {
        await markFailed(tenantId, 'People whose only workspace this is could not be deleted')
        return { ...out, error: 'People whose only workspace this is could not be deleted' }
      }
      continue
    }
    if (Array.isArray(step.blocked) && step.blocked.length && !step.out_of_time && !Number(step.deleted ?? 0)) {
      if (++stalled >= 2) {
        await markFailed(tenantId, `Rows still referenced: ${step.blocked.join(', ')}`)
        return { ...out, error: `Rows still referenced: ${step.blocked.join(', ')}` }
      }
    }
  }
  return out
}

async function markFailed(tenantId: string, message: string): Promise<void> {
  const db = instanceDb() as any
  const row = await loadWorkspaceAnyState(tenantId).catch(() => null)
  await db.from('tenants').update({ purge_status: 'failed', purge_detail: { ...(row?.purge_detail ?? {}), error: message.slice(0, 500), failed_at: new Date().toISOString() } }).eq('id', tenantId)
}

/** The `workspace-purge` job: purge workspaces whose grace period has passed (oldest first, within the budget). */
export async function runDueWorkspacePurges(options: { deadline: number }): Promise<{ purged: number; pending: number; failed: number; skipped?: string }> {
  const db = instanceDb() as any
  const { data, error } = await db.from('tenants').select('id').not('deleted_at', 'is', null).lte('purge_after', new Date().toISOString())
    .neq('purge_status', 'failed').order('purge_after', { ascending: true }).limit(10)
  if (error) return { purged: 0, pending: 0, failed: 0, skipped: missing(error) ? `needs migration ${MIGRATION}` : error.message }
  let purged = 0
  let pending = 0
  let failed = 0
  for (const t of (data ?? []) as any[]) {
    const left = options.deadline - Date.now()
    if (left < 8_000) { pending++; continue }
    const r = await purgeWorkspace(t.id, { budgetMs: left - 2_000 }).catch((e) => ({ done: false, error: String(e?.message ?? e) } as PurgeOutcome))
    if (r.done) purged++
    else if (r.error) failed++
    else pending++
  }
  return { purged, pending, failed }
}

/* ── People ───────────────────────────────────────────────────────────── */

/** delete_user_account; 'gone' when there is no such person. */
export async function deleteAccount(userId: string): Promise<'deleted' | 'anonymised' | 'gone'> {
  await revokeSessions(userId).catch(() => null)
  const db = instanceDb() as any
  await db.from('api_keys').update({ is_revoked: true }).eq('user_id', userId).eq('is_revoked', false).then(() => {}, () => {})
  const { data, error } = await db.rpc('delete_user_account', { p_user_id: userId })
  if (error) {
    if (missing(error)) throw new DeletionUnavailable()
    throw new Error(`delete_user_account: ${error.message}`)
  }
  await invalidateCredentialCache()
  const mode = String((data as any)?.mode ?? 'deleted')
  return mode === 'anonymised' ? 'anonymised' : mode === 'gone' ? 'gone' : 'deleted'
}

/** Remove a person from one workspace: membership, roles, their API keys there; their home moves to another workspace. */
export async function removeFromWorkspace(tenantId: string, userId: string): Promise<{ removed: boolean; keys: number; homeMoved: boolean }> {
  const db = instanceDb() as any
  const next = await otherActiveWorkspace(userId, tenantId)
  const { data: profile } = await db.from('users').select('tenant_id, current_tenant_id').eq('id', userId).maybeSingle()
  if (profile?.tenant_id === tenantId && !next) throw ServiceError.conflict('This is their only workspace: delete the person instead')

  const { data: member } = await db.from('user_memberships').delete().eq('tenant_id', tenantId).eq('user_id', userId).select('id')
  await db.from('user_roles').delete().eq('tenant_id', tenantId).eq('user_id', userId)
  const { data: keys } = await db.from('api_keys').update({ is_revoked: true }).eq('tenant_id', tenantId).eq('user_id', userId).eq('is_revoked', false).select('id')
  const patch: Record<string, string | null> = {}
  if (profile?.tenant_id === tenantId) patch.tenant_id = next
  if (profile?.current_tenant_id === tenantId) patch.current_tenant_id = next
  if (Object.keys(patch).length) {
    const { error } = await db.from('users').update(patch).eq('id', userId)
    if (error) throw new Error(`users: ${error.message}`)
  }
  await invalidateCredentialCache()
  return { removed: Boolean((member ?? []).length), keys: (keys ?? []).length, homeMoved: 'tenant_id' in patch }
}

/** Workspaces where this person is the only active owner. */
export async function soleOwnerOf(userId: string): Promise<Array<{ id: string; name: string }>> {
  const db = instanceDb() as any
  const { data: mine } = await db.from('user_roles').select('tenant_id, role_id').eq('user_id', userId).limit(500)
  const roleIds = [...new Set(((mine ?? []) as any[]).map((l) => l.role_id))]
  if (!roleIds.length) return []
  const { data: ownerRoles } = await db.from('roles').select('id, tenant_id').in('id', roleIds).eq('slug', 'owner').eq('is_system', true)
  const out: Array<{ id: string; name: string }> = []
  for (const role of (ownerRoles ?? []) as any[]) {
    const { data: owners } = await db.from('user_roles').select('user_id').eq('tenant_id', role.tenant_id).eq('role_id', role.id)
    const others = ((owners ?? []) as any[]).map((o) => o.user_id).filter((id: string) => id !== userId)
    let activeOthers = 0
    if (others.length) {
      const { data: active } = await db.from('user_memberships').select('user_id').eq('tenant_id', role.tenant_id).eq('is_active', true).in('user_id', others)
      activeOthers = (active ?? []).length
    }
    if (!activeOthers) {
      const { data: t } = await db.from('tenants').select('id, name').eq('id', role.tenant_id).is('deleted_at', null).maybeSingle()
      if (t) out.push({ id: t.id, name: t.name })
    }
  }
  return out
}
