/**
 * The ONE place server code decides which workspace a person acts in
 * (pen test 2026-12-09, round 2).
 *
 * Never read users.current_tenant_id / users.tenant_id to pick the acting
 * tenant: that row still names a workspace after the membership is
 * deactivated or the workspace is suspended, and code that then writes with
 * the service role would act there anyway. Both helpers ask the database,
 * which answers COALESCE(current, home) only while the membership is active
 * and the workspace is not suspended — the same rule fromSession() and the
 * RLS policies use. null means "no workspace to act in": refuse.
 *
 * __tests__/acting-tenant-source-scan.test.ts fails the build when app/ or
 * lib/ code reads those columns outside an allowlisted, non-deciding use.
 */

type RpcClient = { rpc: (fn: never, args?: never) => PromiseLike<{ data: unknown; error: { message: string } | null }> }

function asTenant(data: unknown): string | null {
  return typeof data === 'string' && data ? data : null
}

/**
 * The signed-in session's acting workspace (get_current_tenant_id() for
 * auth.uid()). Pass the cookie/session client.
 */
export async function sessionTenantId(supabase: unknown): Promise<string | null> {
  const { data, error } = await (supabase as RpcClient).rpc('get_current_tenant_id' as never)
  if (error) throw new Error(error.message)
  return asTenant(data)
}

/**
 * A given user's acting workspace (acting_tenant_id_for(user)). Works with a
 * service-role client (any user) or a session client (only the session's own
 * user; anyone else is null).
 */
export async function actingTenantIdForUser(db: unknown, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null
  const { data, error } = await (db as RpcClient).rpc('acting_tenant_id_for' as never, { p_user_id: userId } as never)
  if (error) throw new Error(error.message)
  return asTenant(data)
}

/** sessionTenantId, throwing 'No tenant' when there is none. */
export async function requireSessionTenantId(supabase: unknown): Promise<string> {
  const tenantId = await sessionTenantId(supabase)
  if (!tenantId) throw new Error('No tenant')
  return tenantId
}
