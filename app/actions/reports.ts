'use server'

import { createClient, getCachedUser } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import type { ReportConfig } from '@/lib/report-sources'
import { getUserPermissions, requirePermission } from '@/lib/permissions-server'
import { assertReportSourcesAllowed, reportSourceAccess, sessionReportContext } from '@/lib/report-object-access'
import { canAccessObject, filterAccessibleIds, type ObjectCapability } from '@/lib/services/object-access'
import { writeAudit } from '@/lib/audit-log'
import { enqueueDeletionJob, kickDeletionProcessor } from '@/lib/deletion-queue'
import { normalizeReportConfig } from '@/lib/report-config'
import { recordAssetChange } from '@/lib/github-sync/enqueue'
import { findRecentDuplicate } from '@/lib/recent-duplicate'
import { normalizeTagList } from '@/lib/tags/normalize'
import { isMissingTagsColumn } from '@/lib/services/tags-column'

async function getAuthContext() {
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) throw new Error('Not authenticated')
  const { data: profile } = await supabase.from('users').select('current_tenant_id, tenant_id').eq('id', user.id).single()
  const tenantId = profile?.current_tenant_id ?? profile?.tenant_id
  if (!tenantId) throw new Error('No tenant')
  return { supabase, userId: user.id, tenantId }
}

/** The person's grant context (object grants, lib/services/object-access). */
async function grantContext(auth: { supabase: any; userId: string; tenantId: string }) {
  return sessionReportContext({ supabase: auth.supabase, tenantId: auth.tenantId, userId: auth.userId, permissions: await getUserPermissions() })
}

/** Throws unless the person may use the report for `capability` (a restricted report they can't see reads as not found). */
async function requireReportGrant(auth: { supabase: any; userId: string; tenantId: string }, id: string, capability: ObjectCapability, failure: string) {
  const ctx = await grantContext(auth)
  if (!(await canAccessObject(ctx, 'report', id, 'view'))) throw new Error(failure)
  if (capability !== 'view' && !(await canAccessObject(ctx, 'report', id, capability))) {
    throw new Error("This report is restricted, and you don't have a grant to change it. Ask an owner or admin.")
  }
}

/** Throws when the config reads a table / integration the person has no grant on. */
async function requireReadableSources(auth: { supabase: any; userId: string; tenantId: string }, config: unknown) {
  const ctx = await grantContext(auth)
  await assertReportSourcesAllowed(auth.supabase, auth.tenantId, config, await reportSourceAccess(ctx))
}

export async function getReport(id: string) {
  await requirePermission('reports.view')
  const auth = await getAuthContext()
  const { supabase, userId } = auth
  // Own or shared reports only (as reports_select RLS and the reports.get read).
  const { data, error } = await (supabase as any)
    .from('reports')
    .select('*')
    .eq('id', id)
    .or(`created_by.eq.${userId},is_shared.eq.true`)
    .single()
  if (error || !data) throw new Error('Report not found')
  await requireReportGrant(auth, id, 'view', 'Report not found')
  return data as any
}

/**
 * Reports hub → AI usage reports: save one of the ready-made Agents & AI
 * usage reports (lib/reports/ai-usage-reports.ts) as the person's own report
 * (reports.create; the source needs agents.view).
 */
export async function addAiUsageReport(key: string): Promise<{ id: string }> {
  await requirePermission('agents.view')
  const { aiUsageReportTemplate } = await import('@/lib/reports/ai-usage-reports')
  const template = aiUsageReportTemplate(String(key ?? ''))
  if (!template) throw new Error('Unknown AI usage report')
  const report = await createReport({ name: template.name, description: template.description, config: template.config, category: 'agents' })
  return { id: String((report as { id: string }).id) }
}

export async function createReport(input: {
  name: string
  description?: string
  config: ReportConfig
  category?: string
  is_shared?: boolean
  tags?: string[]
}) {
  const auth = await getAuthContext()
  const { supabase, userId, tenantId } = auth
  await requirePermission('reports.create')
  const tags = normalizeTagList(input.tags)
  await requireReadableSources(auth, normalizeReportConfig(input.config))

  // A repeated save (double click, retry) reuses the report this user just created.
  const recent = await findRecentDuplicate<{ id: string }>(supabase, 'reports', { tenant_id: tenantId, created_by: userId, name: input.name })
  if (recent) return recent

  const { data, error } = await (supabase as any)
    .from('reports')
    .insert({
      tenant_id: tenantId,
      created_by: userId,
      name: input.name,
      description: input.description || null,
      config: normalizeReportConfig(input.config),
      category: input.category || 'custom',
      is_shared: input.is_shared ?? false,
      ...(tags.length ? { tags } : {}),
    })
    .select('id')
    .single()

  if (error) throw new Error('Failed to create report')
  await writeAudit({
    supabase, tenantId, actorId: userId,
    objectType: 'report', objectId: (data as any).id, action: 'create',
    summary: `Created report "${input.name}"`,
    metadata: { category: input.category || 'custom' },
  })
  void recordAssetChange({ supabase, tenantId, assetType: 'report', assetId: (data as any).id, assetName: input.name, action: 'save', actorId: userId })
  revalidatePath('/reports')
  return data
}

export async function updateReport(id: string, input: {
  name?: string
  description?: string
  config?: ReportConfig
  category?: string
  tags?: string[]
}) {
  const auth = await getAuthContext()
  const { supabase, userId, tenantId } = auth
  await requirePermission('reports.edit_own')
  await requireReportGrant(auth, id, 'edit', 'Failed to update report')
  if (input.config !== undefined) await requireReadableSources(auth, normalizeReportConfig(input.config))
  const updates: Record<string, any> = { updated_at: new Date().toISOString() }
  if (input.tags !== undefined) updates.tags = normalizeTagList(input.tags)
  if (input.name !== undefined) updates.name = input.name
  if (input.description !== undefined) updates.description = input.description || null
  if (input.config !== undefined) updates.config = normalizeReportConfig(input.config)
  if (input.category !== undefined) updates.category = input.category

  const write = () => (supabase as any)
    .from('reports')
    .update(updates)
    .eq('id', id)
    .eq('created_by', userId)
    .select('id')
  let { data: changed, error } = await write()
  // Before migration 20270122150000 there is no tags column: an empty list changes nothing, so save without it.
  if (error && isMissingTagsColumn(error) && Array.isArray(updates.tags) && !updates.tags.length) {
    delete updates.tags
    ;({ data: changed, error } = await write())
  }

  if (error) throw new Error('Failed to update report')
  // Only the creator edits a report: anyone else's is left as it was (the builder then saves a copy).
  if (!changed?.length) return { updated: false }
  void recordAssetChange({ supabase, tenantId, assetType: 'report', assetId: id, assetName: input.name ?? null, action: 'save', actorId: userId })
  revalidatePath('/reports')
  return { updated: true }
}

export async function deleteReport(id: string) {
  const auth = await getAuthContext()
  const { supabase, userId, tenantId } = auth
  await requirePermission('reports.delete')
  await requireReportGrant(auth, id, 'delete', 'Failed to delete report')
  const { data: report } = await (supabase as any).from('reports').select('name').eq('id', id).eq('created_by', userId).single()
  if (!report) throw new Error('Failed to delete report')
  await enqueueDeletionJob(supabase, {
    tenantId,
    createdBy: userId,
    targetType: 'report',
    targetId: id,
    payload: { name: (report as any).name ?? null },
  })
  if (report) {
    await writeAudit({
      supabase, tenantId, actorId: userId,
      objectType: 'report', objectId: id, action: 'delete',
      summary: `Queued deletion for report "${(report as any).name}"`,
    })
  }
  void recordAssetChange({ supabase, tenantId, assetType: 'report', assetId: id, assetName: (report as any).name ?? null, action: 'delete', actorId: userId })
  kickDeletionProcessor()
  revalidatePath('/reports')
}

export async function bulkDeleteReports(ids: string[]) {
  const { supabase, userId, tenantId } = await getAuthContext()
  await requirePermission('reports.delete')

  const requested = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)))
  // Object grants: restricted reports need a Delete grant (the rest are skipped, like other people's).
  const uniqueIds = await filterAccessibleIds(await grantContext({ supabase, userId, tenantId }), 'report', requested, 'delete')
  if (uniqueIds.length === 0) return { queued: 0 }

  const { data: ownedReports, error } = await (supabase as any)
    .from('reports')
    .select('id, name')
    .in('id', uniqueIds)
    .eq('created_by', userId)

  if (error) throw new Error('Failed to queue report deletions')

  const reports = (ownedReports ?? []) as { id: string; name: string | null }[]
  for (const report of reports) {
    await enqueueDeletionJob(supabase, {
      tenantId,
      createdBy: userId,
      targetType: 'report',
      targetId: report.id,
      payload: { name: report.name ?? null },
    })
    await writeAudit({
      supabase,
      tenantId,
      actorId: userId,
      objectType: 'report',
      objectId: report.id,
      action: 'delete',
      summary: `Queued deletion for report "${report.name ?? report.id}"`,
    })
    void recordAssetChange({ supabase, tenantId, assetType: 'report', assetId: report.id, assetName: report.name ?? null, action: 'delete', actorId: userId })
  }

  kickDeletionProcessor()
  revalidatePath('/reports')
  return { queued: reports.length }
}

export async function duplicateReport(id: string) {
  const { supabase, userId, tenantId } = await getAuthContext()
  await requirePermission('reports.create')

  const original = await getReport(id)

  const { data, error } = await (supabase as any)
    .from('reports')
    .insert({
      tenant_id: tenantId,
      created_by: userId,
      name: `${original.name} (Copy)`,
      description: original.description,
      config: normalizeReportConfig(original.config),
      category: original.category,
      is_shared: false,
      ...(Array.isArray(original.tags) && original.tags.length ? { tags: original.tags } : {}),
    })
    .select('id')
    .single()

  if (error) throw new Error('Failed to duplicate report')
  void recordAssetChange({ supabase, tenantId, assetType: 'report', assetId: (data as any).id, assetName: `${original.name} (Copy)`, action: 'save', actorId: userId })
  revalidatePath('/reports')
  return data
}

export async function toggleFavorite(id: string) {
  const auth = await getAuthContext()
  const { supabase, userId } = auth
  await requireReportGrant(auth, id, 'view', 'Report not found')
  const { data: current } = await (supabase as any)
    .from('reports')
    .select('is_favorite')
    .eq('id', id)
    .eq('created_by', userId)
    .single()
  if (!current) return
  await (supabase as any)
    .from('reports')
    .update({ is_favorite: !current.is_favorite })
    .eq('id', id)
    .eq('created_by', userId)
  revalidatePath('/reports')
}

export async function toggleShare(id: string) {
  await requirePermission('reports.share')
  const auth = await getAuthContext()
  const { supabase, userId } = auth
  await requireReportGrant(auth, id, 'edit', 'Report not found')
  const { data: current } = await (supabase as any)
    .from('reports')
    .select('is_shared')
    .eq('id', id)
    .eq('created_by', userId)
    .single()
  if (!current) return
  await (supabase as any)
    .from('reports')
    .update({ is_shared: !current.is_shared })
    .eq('id', id)
    .eq('created_by', userId)
  revalidatePath('/reports')
}
