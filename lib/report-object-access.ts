/**
 * Object grants on reports and on what reports read (lib/services/object-access.ts
 * has the rule). Shared by every report surface: the Reports pages
 * (ui-reads/reports, app/actions/reports), REST /api/v1/reports, the preview
 * route, OData (SavedReports, ReportSources, SavedReportResults), the MCP
 * reports_* tools (and so the Agent), app cards / widgets and form report
 * controls.
 *
 *  - A report with grants is listed / opened / run / exported only for the
 *    people granted View (any grant), changed with Edit, deleted with Delete;
 *    owners and admins (Manage roles) always can.
 *  - A report's SOURCES respect the grants underneath: a data table source
 *    (base or join) the viewer has no grant on, or an API reference source
 *    whose integration they may not run (Execute), reads as an unknown
 *    source — the same answer as a table that doesn't exist, so a restricted
 *    table's existence isn't revealed. Source lists (the builder, MCP,
 *    OData ReportSources) leave such sources out, and the retention
 *    assignments source leaves out restricted tables and their rows.
 *  - Report lists also leave out reports whose source the viewer can't read
 *    (they could only open to an error), as for role permissions.
 *
 * There are no scheduled report runs today; a run without a request context
 * would use reportSourceAccessForUser for the report's owner.
 */

import { getReferenceReportSourceId, isReferenceReportSourceKey } from '@/lib/report-sources'
import {
  deniedObjectIds, deniedObjectIdsForUser, filterAccessibleObjects, requireObjectAccess,
  type ObjectCapability,
} from '@/lib/services/object-access'
import type { AnySupabaseClient, ServiceContext } from '@/lib/services/context'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

/** What a viewer may not read through a report: restricted tables and integrations. */
export interface ReportSourceAccess {
  deniedTableIds: ReadonlySet<string>
  /** Integrations the viewer may not run (their references are not report sources for them). */
  deniedIntegrationIds: ReadonlySet<string>
}

export const OPEN_REPORT_ACCESS: ReportSourceAccess = { deniedTableIds: new Set(), deniedIntegrationIds: new Set() }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The context's restricted tables / integrations (empty for owners / admins). */
export async function reportSourceAccess(ctx: ServiceContext): Promise<ReportSourceAccess> {
  const [deniedTableIds, deniedIntegrationIds] = await Promise.all([
    deniedObjectIds(ctx, 'data_table', 'view'),
    deniedObjectIds(ctx, 'integration', 'execute'),
  ])
  return { deniedTableIds, deniedIntegrationIds }
}

/** A specific person's restricted tables / integrations (runs without a request context). */
export async function reportSourceAccessForUser(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined): Promise<ReportSourceAccess> {
  const [deniedTableIds, deniedIntegrationIds] = await Promise.all([
    deniedObjectIdsForUser(db, tenantId, userId, 'data_table', 'view'),
    deniedObjectIdsForUser(db, tenantId, userId, 'integration', 'execute'),
  ])
  return { deniedTableIds, deniedIntegrationIds }
}

function isOpen(access: ReportSourceAccess | null | undefined): boolean {
  return !access || (!access.deniedTableIds.size && !access.deniedIntegrationIds.size)
}

/** The data table a source key names (custom_table_<id> or a bare id), else null. */
export function sourceTableId(key: string): string | null {
  const raw = key.startsWith('custom_table_') ? key.slice('custom_table_'.length) : key
  return UUID.test(raw) ? raw : null
}

/** The source keys a config reads: its data source and every join. */
export function configSourceKeys(config: any): string[] {
  const keys = [String(config?.data_source ?? ''), ...((Array.isArray(config?.joins) ? config.joins : []) as any[]).map((j) => String(j?.source ?? ''))]
  return [...new Set(keys.filter(Boolean))]
}

/** reference id → integration id, for the reference sources among `keys`. */
async function referenceIntegrations(db: AnySupabaseClient, tenantId: string, keys: string[]): Promise<Map<string, string | null>> {
  const ids = keys.map((k) => (isReferenceReportSourceKey(k) ? getReferenceReportSourceId(k) : null)).filter((id): id is string => Boolean(id && UUID.test(id)))
  const out = new Map<string, string | null>()
  if (!ids.length) return out
  const { data } = await (db as any).from('integration_references').select('id, integration_id').eq('tenant_id', tenantId).in('id', [...new Set(ids)])
  for (const row of (data ?? []) as any[]) out.set(String(row.id), row.integration_id ? String(row.integration_id) : null)
  return out
}

/** The source keys of a config the viewer may not read (restricted tables; references of restricted integrations). */
export async function deniedConfigSources(db: AnySupabaseClient, tenantId: string, config: any, access: ReportSourceAccess | null | undefined, refs?: Map<string, string | null>): Promise<string[]> {
  if (isOpen(access)) return []
  const keys = configSourceKeys(config)
  const integrations = refs ?? (access!.deniedIntegrationIds.size ? await referenceIntegrations(db, tenantId, keys) : new Map())
  return keys.filter((key) => {
    const table = sourceTableId(key)
    if (table) return access!.deniedTableIds.has(table)
    const ref = isReferenceReportSourceKey(key) ? getReferenceReportSourceId(key) : null
    if (ref) {
      const integration = integrations.get(ref)
      return Boolean(integration && access!.deniedIntegrationIds.has(integration))
    }
    return false
  })
}

/**
 * Throw (as executeReportPreview's other source errors do) when the config
 * reads a source the viewer may not: a restricted table or integration, or —
 * for an API key with a table allowlist — a joined table outside it.
 */
export async function assertReportSourcesAllowed(db: AnySupabaseClient, tenantId: string, config: any, access: ReportSourceAccess | null | undefined, scopedTableIds?: readonly string[] | null): Promise<void> {
  const denied = await deniedConfigSources(db, tenantId, config, access)
  if (denied.length) throw new Error(`Unknown data source: ${denied[0]}`)
  if (Array.isArray(scopedTableIds) && scopedTableIds.length) {
    for (const key of configSourceKeys(config).slice(1)) {
      const table = sourceTableId(key)
      if (table && !scopedTableIds.includes(table)) throw new Error('This API key is not allowed to access that table')
    }
  }
}

/** Raw source rows (custom_tables / integration_references) the viewer may read. */
export function allowedTableRows<T extends { id?: unknown }>(rows: readonly T[], access: ReportSourceAccess | null | undefined): T[] {
  if (isOpen(access)) return [...rows]
  return rows.filter((row) => !access!.deniedTableIds.has(String(row.id ?? '')))
}

export function allowedReferenceRows<T extends { integration?: { id?: unknown } | null; integration_id?: unknown }>(rows: readonly T[], access: ReportSourceAccess | null | undefined): T[] {
  if (isOpen(access)) return [...rows]
  return rows.filter((row) => {
    const integration = String(row.integration?.id ?? row.integration_id ?? '')
    return !integration || !access!.deniedIntegrationIds.has(integration)
  })
}

/**
 * Saved reports the context may use for `capability`: the report's own
 * grants, then (view) the sources underneath. Rows need `id` and `config`.
 */
export async function filterReportsForContext<T extends { id?: unknown; config?: unknown }>(ctx: ServiceContext, reports: readonly T[], capability: ObjectCapability = 'view'): Promise<T[]> {
  const granted = await filterAccessibleObjects(ctx, 'report', reports, capability)
  if (!granted.length) return granted
  const access = await reportSourceAccess(ctx)
  if (isOpen(access)) return granted
  const db = ctx.db ?? ctx.supabase
  const refs = access.deniedIntegrationIds.size ? await referenceIntegrations(db, ctx.tenantId, granted.flatMap((r) => configSourceKeys(r.config))) : new Map()
  const out: T[] = []
  for (const report of granted) if (!(await deniedConfigSources(db, ctx.tenantId, report.config, access, refs)).length) out.push(report)
  return out
}

/** Throw unless the context may use the saved report (404 when it may not see it). */
export function requireReportAccess(ctx: ServiceContext, reportId: string | null | undefined, capability: ObjectCapability = 'view'): Promise<void> {
  return requireObjectAccess(ctx, 'report', reportId, capability)
}

/**
 * A ServiceContext for a signed-in person on routes / server actions that
 * don't build one (the session client; permissions as resolved for them).
 */
export function sessionReportContext(input: { supabase: AnySupabaseClient; tenantId: string; userId: string; permissions: Iterable<string> | null | undefined }): ServiceContext {
  return {
    db: input.supabase,
    supabase: input.supabase,
    tenantId: input.tenantId,
    actorId: input.userId,
    // Never ungated: a session without known permissions gets none (grants then apply in full).
    permissions: new Set(input.permissions ?? []),
    authKind: 'session',
    source: 'ui',
  }
}
