/**
 * Connector credentials are not readable by end users (pen test 2026-12-09
 * F-2, migration 20270216100000): `authenticated` has a column grant on
 * tenant_connectors that leaves out `credentials`. Code running with a user
 * (RLS) client selects CONNECTOR_COLUMNS, proves the caller may see the rows
 * through RLS, and then loads the still-encrypted credentials of exactly those
 * rows with the service role through this module.
 */

/** Every tenant_connectors column an end user may read (all but credentials). */
export const CONNECTOR_COLUMNS =
  'id, tenant_id, connector_key, display_name, integration_id, config, is_enabled, last_tested_at, last_test_status, last_test_message, created_by, created_at, updated_at'

type Credentials = Record<string, unknown>

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

/**
 * Stored (encrypted) credentials of connectors `ids` in `tenantId`, keyed by
 * id. Callers pass only ids they already loaded for that tenant (RLS-checked
 * or from trusted server state); the tenant filter is kept as defence in depth.
 * `serviceDb`: a service-role client, or a function returning one (services
 * pass `() => serviceRoleClient(ctx)`), resolved only when there is a row to
 * load; omitted, a fresh one is created.
 */
export async function loadConnectorCredentials(tenantId: string, ids: readonly string[], serviceDb?: Db | (() => Db | Promise<Db>)): Promise<Map<string, Credentials>> {
  const out = new Map<string, Credentials>()
  const wanted = [...new Set(ids.filter(Boolean).map(String))]
  if (!tenantId || !wanted.length) return out
  // Via lib/cron-auth (which wraps lib/providers/db) so existing mocks apply.
  const db: Db = typeof serviceDb === 'function' ? await serviceDb() : serviceDb ?? (await import('@/lib/cron-auth')).createServiceClient()
  const { data, error } = await db.from('tenant_connectors')
    .select('id, credentials').eq('tenant_id', tenantId).in('id', wanted)
  if (error) throw new Error(`Connector credentials load failed: ${error.message ?? error}`)
  for (const row of (data ?? []) as Array<{ id: string; credentials: Credentials | null }>) out.set(String(row.id), row.credentials ?? {})
  return out
}

/** `rows` with each row's stored credentials attached (see loadConnectorCredentials). */
export async function withConnectorCredentials<T extends { id: string; tenant_id?: string | null }>(
  tenantId: string,
  rows: readonly T[],
  serviceDb?: Db | (() => Db | Promise<Db>),
): Promise<Array<T & { credentials: Credentials }>> {
  const creds = await loadConnectorCredentials(tenantId, rows.map((row) => row.id), serviceDb)
  return rows.map((row) => ({ ...row, credentials: creds.get(String(row.id)) ?? {} }))
}
