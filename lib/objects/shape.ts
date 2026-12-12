/**
 * The object's own reference (inputs, outputs, request_config) for a source
 * list, with the tables' columns and the references' inputs / outputs read
 * from the tenant's rows. Shared by lib/services/objects and the import
 * (lib/portability/import), so an imported object's reference matches one
 * created in the app.
 */

import { normalizeObjectSource, objectReferenceShape, type ObjectReferenceShape, type ObjectSource } from './model'

/* eslint-disable @typescript-eslint/no-explicit-any -- a client of any schema */

export async function loadObjectReferenceShape(db: any, tenantId: string, objectId: string, rawSources: unknown[], config?: unknown): Promise<ObjectReferenceShape> {
  const sources: ObjectSource[] = rawSources.map(normalizeObjectSource)
  const tableIds = [...new Set(sources.filter((s) => s.sourceType === 'table' && s.tableId).map((s) => s.tableId as string))]
  const referenceIds = [...new Set(sources.filter((s) => s.sourceType === 'reference' && s.referenceId).map((s) => s.referenceId as string))]
  const [{ data: tables }, { data: references }] = await Promise.all([
    tableIds.length ? db.from('custom_tables').select('id, columns').eq('tenant_id', tenantId).in('id', tableIds) : Promise.resolve({ data: [] }),
    referenceIds.length ? db.from('integration_references').select('id, inputs, outputs').eq('tenant_id', tenantId).in('id', referenceIds) : Promise.resolve({ data: [] }),
  ])
  return objectReferenceShape(objectId, sources, {
    tables: new Map(((tables ?? []) as any[]).map((t) => [t.id, t])),
    references: new Map(((references ?? []) as any[]).map((r) => [r.id, r])),
  }, config)
}
