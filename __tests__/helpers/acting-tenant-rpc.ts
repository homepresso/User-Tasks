/**
 * The database's acting-tenant rules (lib/acting-tenant.ts, migrations
 * 20270213100000 / 20270216100000 / 20270216100300) over in-memory tables,
 * for the test fakes:
 *  - get_current_tenant_id(): for the signed-in user (none: null, as for the
 *    service role);
 *  - acting_tenant_id_for(user): COALESCE(current, home) unless that
 *    membership is inactive, the workspace deleted or the user deleted; a
 *    session may only ask about itself;
 *  - user_is_active_member(user, tenant).
 */
type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- untyped rows

export function actingTenantOf(tables: Record<string, Row[]>, userId: unknown): string | null {
  const user = (tables.users ?? []).find((u) => u.id === userId && !u.deleted_at)
  const id = (user?.current_tenant_id ?? user?.tenant_id ?? null) as string | null
  if (!id) return null
  if ((tables.user_memberships ?? []).some((m) => m.user_id === userId && m.tenant_id === id && m.is_active === false)) return null
  if ((tables.tenants ?? []).some((t) => t.id === id && t.deleted_at)) return null
  return id
}

export function isActiveMember(tables: Record<string, Row[]>, userId: unknown, tenantId: unknown): boolean {
  if (!userId || !tenantId) return false
  if ((tables.tenants ?? []).some((t) => t.id === tenantId && t.deleted_at)) return false
  const rows = (tables.user_memberships ?? []).filter((m) => m.user_id === userId && m.tenant_id === tenantId)
  if (rows.some((m) => m.is_active !== false)) return true
  if (rows.some((m) => m.is_active === false)) return false
  return (tables.users ?? []).some((u) => u.id === userId && !u.deleted_at && (u.tenant_id === tenantId || u.current_tenant_id === tenantId))
}

export function actingTenantRpcs(tables: Record<string, Row[]>, authUserId?: string): Record<string, (args: Record<string, unknown>) => { data: unknown }> {
  return {
    get_current_tenant_id: () => ({ data: authUserId ? actingTenantOf(tables, authUserId) : null }),
    acting_tenant_id_for: (args) => ({ data: authUserId && authUserId !== args.p_user_id ? null : actingTenantOf(tables, args.p_user_id) }),
    user_is_active_member: (args) => ({ data: isActiveMember(tables, args.p_user_id, args.p_tenant_id) }),
  }
}
