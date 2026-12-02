/**
 * Saved reports: portable export / import. Shared by
 * GET /api/v1/reports/{id}/export, POST /api/v1/reports/import and the MCP
 * reports_export / reports_import tools. Imports always create a new report
 * (config normalised as on create).
 *
 * Object grants (lib/services/object-access): export needs View on a
 * restricted report, tags need Edit, and an import may only read sources
 * the importer may read (lib/report-object-access) — a restricted table
 * (base or join) or a reference of an integration they may not run answers
 * "Unknown data source", as running the report would; an API key's table
 * allowlist applies to every table the config reads.
 */

import { normalizeReportConfig } from '@/lib/report-config'
import { scopeReportRead, scopeReportWrite } from '@/lib/reports-access'
import { manifestTags } from '@/lib/tags/normalize'
import { getDb, requirePerm, ServiceError, type ServiceContext } from './context'
import { audit, dbError, syncChange } from './_shared'
import { requireObjectAccess } from './object-access'
import { configSourceKeys, deniedConfigSources, reportSourceAccess, sourceTableId } from '@/lib/report-object-access'
import { isMissingTagsColumn, tagsNotApplied, validTags } from './tags-column'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped reports table (jsonb config) */

export const REPORT_EXPORT_VERSION = 1

export interface ReportExport {
  version: number
  asset_type: 'report'
  report: { name: string; description: string | null; category: string | null; is_shared: boolean; config: unknown; tags?: string[] }
}

export async function exportReport(ctx: ServiceContext, reportId: string): Promise<ReportExport> {
  requirePerm(ctx, 'reports.view')
  // Object grants: a restricted report exports only for the people granted (lib/services/object-access).
  await requireObjectAccess(ctx, 'report', reportId, 'view')
  const { data, error } = await scopeReportRead((ctx.supabase as any).from('reports')
    .select('*').eq('id', reportId).eq('tenant_id', ctx.tenantId), ctx.actorId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Report not found')
  await audit(ctx, { objectType: 'report', objectId: reportId, action: 'export', summary: `Exported report "${data.name}"` })
  return {
    version: REPORT_EXPORT_VERSION,
    asset_type: 'report',
    report: {
      name: data.name,
      description: data.description ?? null,
      category: data.category ?? null,
      is_shared: data.is_shared ?? false,
      config: data.config,
      ...(Array.isArray(data.tags) && data.tags.length ? { tags: data.tags.map(String) } : {}),
    },
  }
}

/** Create a report from an export document (`{ report: {...} }`) or the bare report object. */
export async function importReport(ctx: ServiceContext, input: { payload: unknown; name_override?: string }) {
  requirePerm(ctx, 'reports.create')
  const raw = input.payload as any
  const payload = raw?.report ?? raw
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw ServiceError.validation('Import must contain a report object')
  const name = String(input.name_override ?? payload.name ?? '').trim()
  if (!name || !payload.config || typeof payload.config !== 'object') throw ServiceError.validation('Imported report must include name and config')
  const config = normalizeReportConfig(payload.config)
  await assertImportableSources(ctx, config)

  const { data, error } = await (ctx.supabase as any).from('reports').insert({
    tenant_id: ctx.tenantId,
    created_by: ctx.actorId,
    name,
    description: typeof payload.description === 'string' ? payload.description.trim() || null : null,
    category: typeof payload.category === 'string' ? payload.category.trim() || null : null,
    is_shared: payload.is_shared === true,
    config,
    ...(manifestTags(payload.tags).length ? { tags: manifestTags(payload.tags) } : {}),
  }).select('*').single()
  if (error || !data) throw dbError(error, 'Failed to import report')
  await audit(ctx, { objectType: 'report', objectId: data.id, action: 'create', summary: `Imported report "${data.name}"`, metadata: { kind: 'import' } })
  return data
}

/**
 * Refuse an import whose config reads a source the importer may not: every
 * source the config names (the base, each join; data tables and API
 * references — a reference counts as its integration). Same answer as
 * running it ("Unknown data source"), so a restricted table's existence
 * isn't revealed. A single import is refused whole, like a config error.
 */
async function assertImportableSources(ctx: ServiceContext, config: unknown): Promise<void> {
  const denied = await deniedConfigSources(getDb(ctx), ctx.tenantId, config, await reportSourceAccess(ctx))
  if (denied.length) throw ServiceError.validation(`Unknown data source: ${denied[0]}`)
  const allow = ctx.resourceScopes?.table_ids ?? []
  if (allow.length) {
    const outside = configSourceKeys(config).find((key) => { const table = sourceTableId(key); return Boolean(table && !allow.includes(table)) })
    if (outside) throw ServiceError.forbidden('This API key is not allowed to access that table')
  }
}

/**
 * Replace a report's tags (the "Tags…" quick action, bulk tags, the
 * Settings → Tags tools). reports.edit_own and — as for every report edit —
 * only the report's creator (RLS for the app; scopeReportWrite for API keys
 * and MCP). Tags are list metadata: the config is untouched. Audited and
 * queued for GitHub sync.
 */
export async function setReportTags(ctx: ServiceContext, reportId: string, tags: unknown) {
  requirePerm(ctx, 'reports.edit_own')
  await requireObjectAccess(ctx, 'report', reportId, 'edit')
  const next = validTags(tags)
  const { data, error } = await scopeReportWrite((ctx.supabase as any).from('reports')
    .update({ tags: next, updated_at: new Date().toISOString() })
    .eq('id', reportId).eq('tenant_id', ctx.tenantId), ctx.actorId)
    .select('id, name, tags')
  if (error) throw isMissingTagsColumn(error) ? tagsNotApplied('reports') : dbError(error, 'Failed to update the report')
  const row = (data ?? [])[0]
  if (!row) throw ServiceError.forbidden("Only the report's creator can change its tags")
  await audit(ctx, { objectType: 'report', objectId: reportId, action: 'update', summary: `Tags of report "${row.name}" set to ${next.join(', ') || '(none)'}`, diff: { tags: { before: null, after: next } } })
  await syncChange(ctx, 'report', row)
  return row as { id: string; name: string; tags: string[] }
}
