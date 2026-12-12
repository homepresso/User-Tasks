import { createClient, getCachedUser } from '@/lib/supabase/server'
import { requireSessionTenantId } from '@/lib/acting-tenant'

/**
 * Session user and their current tenant for server actions (falls back to the
 * home tenant). Throws when signed out or tenant-less. Not a server action
 * itself: import it from 'use server' modules.
 *
 * The tenant comes from get_current_tenant_id() (pen test 2026-12-09 F-8):
 * COALESCE(current, home), but NULL for a workspace where the membership is
 * inactive or that is suspended — the same answer fromSession() and the RLS
 * policies use, so a deactivated member can't act there through a
 * service-role write that trusts this tenant id.
 */
export async function requireTenant() {
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) throw new Error('Not authenticated')
  const tenantId = await requireSessionTenantId(supabase)
  return { supabase, user, tenantId }
}
