import { NextRequest, NextResponse } from 'next/server'
import { createClient, getCachedUser } from '@/lib/supabase/server'
import { executeReference } from '@/lib/reference-executor'
import { getCurrentTenantId, getOwnedReference } from '@/lib/integrations/auth'
import { createServiceClient, isAuthorizedServiceCall } from '@/lib/cron-auth'
import { getUserPermissions } from '@/lib/permissions-server'
import { userMayAccess } from '@/lib/services/object-access'
import { identityInputTrust, UNTRUSTED_INPUTS } from '@/lib/integrations/identity-trust'

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}))
  const referenceId = body?.referenceId
  const inputs = body?.inputs
  if (!referenceId) return NextResponse.json({ error: 'referenceId is required' }, { status: 400 })

  // Processor path — trusted server-to-server call from the agent executor.
  // tenant_id / acting_user_id are trusted ONLY because the processor secret verified.
  if (isAuthorizedServiceCall(request)) {
    const tenantId = String(body?.tenant_id ?? '').trim()
    if (!tenantId) return NextResponse.json({ error: 'tenant_id is required for processor calls' }, { status: 400 })
    const actingUserId = String(body?.acting_user_id ?? '').trim() || null
    const supabase = createServiceClient()
    try {
      // Verify the reference belongs to the resolved tenant before executing.
      const reference = await getOwnedReference(supabase, tenantId, referenceId) as { integration_id?: string | null }
      // Object grants (lib/services/object-access): the call acts for acting_user_id, who must be
      // allowed to run a restricted integration (Execute); without one nobody vouches and a
      // restricted integration is refused. Answered as not found, like the session path.
      if (reference?.integration_id && !(await userMayAccess(supabase as any, tenantId, actingUserId, 'integration', String(reference.integration_id), 'execute')).ok) {
        return NextResponse.json({ error: 'Reference not found' }, { status: 404 })
      }
      const result = await executeReference({
        supabase,
        referenceId,
        inputValues: inputs ?? {},
        timeout: 30000,
        caller: { traceId: '', callerType: 'api', callerId: actingUserId },
        expectedTenantId: tenantId,
        // The agent executor: the person it acts for (Firebase "Act as: signed-in person");
        // its inputs were written by a model, so they never choose the identity (as_uid …).
        actor: actingUserId ? { userId: actingUserId } : null,
        inputTrust: UNTRUSTED_INPUTS,
      })
      return NextResponse.json(result)
    } catch (e: any) {
      const message = e.message ?? 'Execution failed'
      const status = message === 'Reference not found' ? 404 : 500
      return NextResponse.json({ error: message }, { status })
    }
  }

  // Session path — authenticated browser user.
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Same gate as POST /api/v1/references/{id}/execute: running a reference
  // calls the external system with the workspace's saved credentials, and
  // readOnly only restricts custom references.
  const perms = await getUserPermissions()
  if (!perms.has('integrations.test')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  try {
    const tenantId = await getCurrentTenantId(supabase, user.id)
    const owned = await getOwnedReference(supabase, tenantId, referenceId, undefined, { userId: user.id, permissions: perms, capability: 'execute' }) as { integration_id?: string | null }
    // Browser sessions only read here: write references run from workflows,
    // form rule actions / table changes (server, saved targets), agents and the API.
    const result = await executeReference({
      supabase,
      referenceId,
      inputValues: inputs ?? {},
      timeout: 30000,
      caller: { traceId: '', callerType: 'api', callerId: user.id },
      expectedTenantId: tenantId,
      readOnly: true,
      actor: { userId: user.id },
      // as_uid / as_user only from people who can edit the reference or its connector.
      inputTrust: await identityInputTrust(supabase as any, tenantId, user.id, perms, owned?.integration_id ?? null),
    })
    return NextResponse.json(result)
  } catch (e: any) {
    const message = e.message ?? 'Execution failed'
    const status = message === 'Reference not found' ? 404 : e?.name === 'CustomReferenceError' || e?.name === 'ReadOnlyReferenceError' ? (e.status ?? 400) : 500
    return NextResponse.json({ error: message }, { status })
  }
}
