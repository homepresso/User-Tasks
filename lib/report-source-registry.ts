import type { SupabaseClient } from '@supabase/supabase-js'
import {
  REPORT_SOURCES,
  customTableToSource,
  getReferenceReportSourceId,
  isReferenceReportSourceKey,
  referenceToSource,
  type ReportSource,
} from '@/lib/report-sources'
import { scopeReportSourceToWorkflow, workflowIdOfSourceInputs } from '@/lib/report-workflow-variables'
import { INSTANCE_REPORT_SOURCES, isInstanceReportSourceKey } from '@/lib/instance-admin/report-sources'
import { getConnectorDefinition } from '@/lib/connectors/registry'
import { referenceRisk } from '@/lib/connectors/reference-risk'
import { staticReferenceReadVerdict } from '@/lib/integrations/read-only-reference'
import { allowedReferenceRows, allowedTableRows, type ReportSourceAccess } from '@/lib/report-object-access'

const STATIC_SOURCE_KEYS = new Set(REPORT_SOURCES.map((source) => source.key))
/**
 * A reference may be a report source only when it can only read (a report
 * runs it read-only, on every open, preview and feed: lib/integrations/read-only-reference).
 */
export function isReadOnlyReportReference(reference: { request_config?: any; integration?: { type?: string | null } | null }): boolean {
  const type = reference.integration?.type ? String(reference.integration.type) : null
  const risk = reference.request_config?.connector_template && type ? referenceRisk(reference, getConnectorDefinition(type)) : null
  return staticReferenceReadVerdict(reference, type, risk) === 'read'
}

/** Why a reference report source is refused. */
export const WRITE_REFERENCE_SOURCE_MESSAGE =
  'This API reference can change data in the connected system, so it cannot be a report source (reports run their source every time they are opened). Use a reference that only reads (GET), or run it from a workflow.'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function loadCustomTableSource(supabase: SupabaseClient, tenantId: string, sourceKey: string) {
  let candidateTableId: string | null = null
  if (sourceKey.startsWith('custom_table_')) {
    candidateTableId = sourceKey.replace('custom_table_', '')
  } else if (UUID_PATTERN.test(sourceKey)) {
    candidateTableId = sourceKey
  }
  if (!candidateTableId) return undefined

  const { data } = await (supabase as any)
    .from('custom_tables')
    .select('id, name, columns, views, tenant_id')
    .eq('id', candidateTableId)
    .eq('tenant_id', tenantId)
    .single()

  return data ? customTableToSource(data) : undefined
}

async function loadReferenceSource(supabase: SupabaseClient, tenantId: string, sourceKey: string) {
  const referenceId = getReferenceReportSourceId(sourceKey)
  if (!referenceId) return undefined

  const { data } = await (supabase as any)
    .from('integration_references')
    .select('id, name, description, inputs, outputs, request_config, integration:integrations(id, name, type)')
    .eq('id', referenceId)
    .eq('tenant_id', tenantId)
    .single()

  if (!data) return undefined
  if (!isReadOnlyReportReference(data)) throw new Error(WRITE_REFERENCE_SOURCE_MESSAGE)
  return referenceToSource(data)
}

/**
 * `options.instance`: also the "UserTasks instance" sources (callers pass it for instance admins only).
 * `options.access`: the viewer's restricted tables / integrations (object grants) — left out.
 */
export async function listTenantReportSources(supabase: SupabaseClient, tenantId: string, options: { instance?: boolean; access?: ReportSourceAccess | null } = {}) {
  const [customTablesResult, referenceResult] = await Promise.all([
    (supabase as any)
      .from('custom_tables')
      .select('id, name, columns, views')
      .eq('tenant_id', tenantId)
      .order('name'),
    (supabase as any)
      .from('integration_references')
      .select('id, name, description, inputs, outputs, request_config, integration:integrations(id, name, type)')
      .eq('tenant_id', tenantId)
      .order('name'),
  ])

  if (customTablesResult.error) throw customTablesResult.error
  if (referenceResult.error) throw referenceResult.error

  const dynamicTableSources = allowedTableRows((customTablesResult.data ?? []) as any[], options.access).map((table: any) => customTableToSource(table))
  // Only references that can only read are offered (write references never become report sources).
  const referenceSources = allowedReferenceRows((referenceResult.data ?? []) as any[], options.access)
    .filter((reference: any) => isReadOnlyReportReference(reference))
    .map((reference: any) => referenceToSource(reference))

  return [...REPORT_SOURCES, ...(options.instance ? INSTANCE_REPORT_SOURCES : []), ...dynamicTableSources, ...referenceSources]
}

/**
 * A report source by key. `sourceInputs.workflow_id` scopes a workflow-scoped
 * source (Workflow runs, Tasks) to that workflow and adds its variable
 * columns; an unknown workflow (or one of another workspace) is an error.
 */
export async function resolveTenantReportSource(
  supabase: SupabaseClient,
  tenantId: string,
  sourceKey: string,
  sourceInputs?: Record<string, unknown> | null,
): Promise<ReportSource | undefined> {
  if (STATIC_SOURCE_KEYS.has(sourceKey)) {
    const source = REPORT_SOURCES.find((candidate) => candidate.key === sourceKey)
    const workflowId = source?.workflowScoped ? workflowIdOfSourceInputs(sourceInputs) : null
    if (!source || !workflowId) return source
    const scoped = await scopeReportSourceToWorkflow(supabase, tenantId, source, workflowId)
    if (!scoped) throw new Error('Workflow not found for this report')
    return scoped
  }

  // UserTasks instance sources: every read checks the instance admin (lib/services/instance-admin/report-rows.ts).
  if (isInstanceReportSourceKey(sourceKey)) return INSTANCE_REPORT_SOURCES.find((s) => s.key === sourceKey)

  if (isReferenceReportSourceKey(sourceKey)) {
    return loadReferenceSource(supabase, tenantId, sourceKey)
  }

  return loadCustomTableSource(supabase, tenantId, sourceKey)
}
