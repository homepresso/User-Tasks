/**
 * Data-table grants across workspaces (lib/services/object-access.ts applied
 * to the session reads of the Data pages).
 *
 * Dashboard reads run on the cookie client, and in the unified "All
 * organizations" view RLS returns tables of EVERY workspace the person
 * belongs to, while the context's tenant is only their home workspace. A
 * grant lives in the table's own workspace, so a table of another workspace
 * is checked against that workspace's grants and the person's roles there
 * (deniedObjectIdsForUser: Manage roles there bypasses; an inactive
 * membership denies every restricted table). Tables of the context's
 * workspace use the per-request check (canAccessObject / deniedObjectIds).
 */

import { getDb, ServiceError, type ServiceContext } from './context'
import { deniedObjectIds, deniedObjectIdsForUser, grantReadDb, type ObjectCapability } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i


const otherCache = new WeakMap<object, Map<string, Promise<Set<string>>>>()

/** Restricted tables of `tenantId` the context's person may not use for `capability`. */
export function deniedTablesIn(ctx: ServiceContext, tenantId: string | null | undefined, capability: ObjectCapability = 'view'): Promise<Set<string>> {
  if (!tenantId || tenantId === ctx.tenantId) return deniedObjectIds(ctx, 'data_table', capability)
  let byKey = otherCache.get(ctx)
  if (!byKey) { byKey = new Map(); otherCache.set(ctx, byKey) }
  const key = `${tenantId}:${capability}`
  let p = byKey.get(key)
  if (!p) {
    p = grantReadDb(ctx).then((db) => deniedObjectIdsForUser(db, tenantId, ctx.actorId, 'data_table', capability))
    byKey.set(key, p)
  }
  return p
}

/** Table rows (with tenant_id; missing = the context's workspace) the person may use. */
export async function trimTables<T>(ctx: ServiceContext, rows: readonly T[], capability: ObjectCapability = 'view'): Promise<T[]> {
  if (!rows.length) return [...rows]
  const tenants = [...new Set(rows.map((r) => String((r as any)?.tenant_id ?? ctx.tenantId)))]
  const denied = new Map<string, Set<string>>()
  await Promise.all(tenants.map(async (t) => { denied.set(t, await deniedTablesIn(ctx, t, capability)) }))
  return rows.filter((r) => !denied.get(String((r as any)?.tenant_id ?? ctx.tenantId))?.has(String((r as any)?.id ?? '')))
}

/**
 * May the person use this table (any workspace they can read it in)? A table
 * they can't read at all (RLS / not found) is the caller's not-found case:
 * this returns true so the caller's own read decides.
 */
export async function canUseTable(ctx: ServiceContext, tableId: string | null | undefined, capability: ObjectCapability = 'view'): Promise<boolean> {
  if (!tableId || !UUID.test(String(tableId))) return true
  const { data } = await (getDb(ctx) as any).from('custom_tables').select('id, tenant_id').eq('id', tableId).maybeSingle()
  const tenant = data?.tenant_id ? String(data.tenant_id) : ctx.tenantId
  return !(await deniedTablesIn(ctx, tenant, capability)).has(String(tableId))
}

/** Throw "Table not found" unless the person may use the table (see canUseTable). */
export async function requireUsableTable(ctx: ServiceContext, tableId: string | null | undefined, capability: ObjectCapability = 'view'): Promise<void> {
  if (!(await canUseTable(ctx, tableId, capability))) throw ServiceError.notFound('Table not found')
}

/** The table of a row (for row-id-only reads), or null. */
export async function tableOfRow(ctx: ServiceContext, rowId: string): Promise<string | null> {
  if (!UUID.test(String(rowId))) return null
  const { data } = await (getDb(ctx) as any).from('custom_table_rows').select('table_id').eq('id', rowId).maybeSingle()
  return data?.table_id ? String(data.table_id) : null
}

/* ── A signed-in person without a ServiceContext (server actions) ──────── */

/**
 * Restricted tables among `rows` (with tenant_id) that `userId` may not use,
 * each judged in its own workspace (deniedObjectIdsForUser: active
 * membership; Manage roles there bypasses). `grantDb` reads the grants (the
 * service client where configured); the caller already read `rows` with its
 * own client. For server actions that hold the cookie client and the user and
 * should not open a second session context just for this check.
 */
export async function trimTablesForUser<T>(grantDb: any, userId: string, rows: readonly T[], capability: ObjectCapability = 'view'): Promise<T[]> {
  if (!rows.length) return [...rows]
  const tenants = [...new Set(rows.map((r) => String((r as any)?.tenant_id ?? '')).filter(Boolean))]
  const denied = new Map<string, Set<string>>()
  await Promise.all(tenants.map(async (t) => { denied.set(t, await deniedObjectIdsForUser(grantDb, t, userId, 'data_table', capability)) }))
  return rows.filter((r) => {
    const t = String((r as any)?.tenant_id ?? '')
    // A row without a workspace can't be judged: refuse it (fail closed).
    return Boolean(t) && !denied.get(t)?.has(String((r as any)?.id ?? ''))
  })
}

/** Throw "Table not found" unless `userId` may use the table (read with `db`, the caller's client; grants with `grantDb`). */
export async function requireUsableTableForUser(db: any, grantDb: any, userId: string, tableId: string | null | undefined, capability: ObjectCapability = 'view'): Promise<void> {
  if (!tableId || !UUID.test(String(tableId))) return
  const { data } = await db.from('custom_tables').select('id, tenant_id').eq('id', tableId).maybeSingle()
  // Not readable at all: the caller's own read answers "not found".
  if (!data?.tenant_id) return
  if (!(await trimTablesForUser(grantDb, userId, [{ id: String(tableId), tenant_id: String(data.tenant_id) }], capability)).length) {
    throw ServiceError.notFound('Table not found')
  }
}
