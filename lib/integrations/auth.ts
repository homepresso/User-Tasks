import type { SupabaseClient } from '@supabase/supabase-js'
import { actingTenantIdForUser } from '@/lib/acting-tenant'
import { decryptSensitiveFields } from '@/lib/secret-fields'
import type { ServiceContext } from '@/lib/services/context'
import { canAccessObject, type ObjectCapability } from '@/lib/services/object-access'

/**
 * The signed-in person a session route acts for, to enforce the integration's
 * object grants (lib/services/object-access): a restricted integration (and
 * its references) is not found for people outside its grants; `capability`
 * (execute / edit) must be granted too.
 */
export interface IntegrationGrantCheck {
  userId: string
  permissions: ReadonlySet<string>
  capability: ObjectCapability
}

async function grantAllows(supabase: SupabaseClient, tenantId: string, integrationId: string | null | undefined, grant?: IntegrationGrantCheck): Promise<boolean> {
  if (!grant || !integrationId) return true
  const ctx: ServiceContext = { db: supabase as any, supabase: supabase as any, tenantId, actorId: grant.userId, permissions: grant.permissions, authKind: 'session', source: 'ui' }
  return canAccessObject(ctx, 'integration', String(integrationId), grant.capability)
}

/** The user's acting workspace (lib/acting-tenant.ts); throws 'No tenant' when there is none. */
export async function getCurrentTenantId(supabase: SupabaseClient, userId: string) {
  const tenantId = await actingTenantIdForUser(supabase, userId)
  if (!tenantId) throw new Error('No tenant')
  return tenantId
}

export async function getOwnedIntegration(
  supabase: SupabaseClient,
  tenantId: string,
  integrationId: string,
  select = '*',
  grant?: IntegrationGrantCheck,
) {
  const { data, error } = await supabase
    .from('integrations')
    .select(select)
    .eq('id', integrationId)
    .eq('tenant_id', tenantId)
    .single()

  if (error || !data) throw new Error('Integration not found')
  if (!(await grantAllows(supabase, tenantId, integrationId, grant))) throw new Error('Integration not found')
  // Central read boundary: credential fields are encrypted at rest — hand
  // callers (test/execute/db paths) the decrypted shape they always consumed.
  const row = data as any
  if (row.config) row.config = decryptSensitiveFields(row.config)
  return data
}

export async function getOwnedReference(
  supabase: SupabaseClient,
  tenantId: string,
  referenceId: string,
  select = 'id, tenant_id, integration_id',
  grant?: IntegrationGrantCheck,
) {
  const columns = grant && !/\bintegration_id\b/.test(select) ? `${select}, integration_id` : select
  const { data, error } = await supabase
    .from('integration_references')
    .select(columns)
    .eq('id', referenceId)
    .eq('tenant_id', tenantId)
    .single()

  if (error || !data) throw new Error('Reference not found')
  if (!(await grantAllows(supabase, tenantId, (data as any).integration_id, grant))) throw new Error('Reference not found')
  return data
}
