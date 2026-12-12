import { NextRequest, NextResponse } from 'next/server'
import { createClient, getCachedUser } from '@/lib/supabase/server'
import { executeReference } from '@/lib/reference-executor'
import { getCurrentTenantId, getOwnedIntegration, getOwnedReference } from '@/lib/integrations/auth'
import { getUserPermissions } from '@/lib/permissions-server'
import { isWriteReference } from '@/lib/custom-references/types'
import { referenceChangesData } from '@/lib/integrations/reference-changes'
import { ReadOnlyReferenceError } from '@/lib/integrations/read-only-reference'
import { identityInputTrust } from '@/lib/integrations/identity-trust'

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // Executing a reference makes an authenticated call with the integration's
  // credentials — the same permission as the API / MCP reference execute.
  const perms = await getUserPermissions()
  if (!perms.has('integrations.test') && !perms.has('integrations.edit')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const body = await request.json()
  const { reference_id, inputs, capture_schema, confirm_write } = body
  const tenantId = await getCurrentTenantId(supabase, user.id)

  // A method an extension generates for its own connection (`ext:<id>:<method>`).
  if (typeof reference_id === 'string' && reference_id.startsWith('ext:')) {
    const { ExtensionReferenceError, runExtensionReference } = await import('@/lib/extensions/connection-references')
    const integrationId = typeof body.integration_id === 'string' ? body.integration_id : ''
    const { data: integration } = await supabase.from('integrations').select('id, type, tenant_id').eq('id', integrationId).eq('tenant_id', tenantId).maybeSingle()
    if (!integration) return NextResponse.json({ error: 'Reference not found' }, { status: 404 })
    try {
      await getOwnedIntegration(supabase, tenantId, integrationId, 'id', { userId: user.id, permissions: perms, capability: 'execute' })
    } catch {
      return NextResponse.json({ error: 'Reference not found' }, { status: 404 })
    }
    try {
      const result = await runExtensionReference(
        { tenantId, actorId: user.id, db: supabase, permissions: perms },
        { referenceId: reference_id, integration, inputs: inputs && typeof inputs === 'object' ? inputs : {}, confirmWrite: confirm_write === true },
      )
      return NextResponse.json(result)
    } catch (e: any) {
      if (e instanceof ExtensionReferenceError) return NextResponse.json({ status: e.status, error: e.message, code: e.code }, { status: e.code === 'confirm_write' || e.code === 'confirmation_required' ? 409 : 200 })
      return NextResponse.json({ error: e?.message ?? 'Execution failed' }, { status: 500 })
    }
  }

  // New path: use shared executor with reference_id + inputs
  if (reference_id) {
    try {
      const owned: any = await getOwnedReference(supabase, tenantId, reference_id, 'id, tenant_id, integration_id, request_config', { userId: user.id, permissions: perms, capability: 'execute' })
      // A reference that changes data (a custom write kind, or a connector template of risk write / destructive)
      // runs only on an explicit, confirmed "Run test" by someone with Manage references; every other test runs
      // read-only (the executor refuses a write by method / operation / statement and the person can confirm then).
      const changes = referenceChangesData(owned) ?? (isWriteReference(owned) ? 'write' : null)
      const confirmed = confirm_write === true
      if (changes && !confirmed) {
        return NextResponse.json({ error: `This reference ${changes === 'destructive' ? 'is destructive' : 'changes data'} — confirm to run it for real`, code: 'confirm_write', risk: changes }, { status: 409 })
      }
      if (confirmed && !perms.has('integrations.manage_references')) {
        return NextResponse.json({ error: 'Running a reference that changes data needs the Manage references permission', code: 'forbidden' }, { status: 403 })
      }
      let result
      try {
        result = await executeReference({
          supabase,
          referenceId: reference_id,
          inputValues: inputs ?? {},
          timeout: 30000,
          caller: { traceId: '', callerType: 'manual_test', callerId: user.id },
          expectedTenantId: tenantId,
          ...(confirmed ? {} : { readOnly: true }),
          // The tester is the signed-in person (Firebase "Act as: signed-in person").
          actor: { userId: user.id },
          // as_uid / as_user only from people who can edit the reference or its connector.
          inputTrust: await identityInputTrust(supabase as any, tenantId, user.id, perms, owned?.integration_id ?? null),
        })
      } catch (e) {
        if (e instanceof ReadOnlyReferenceError) return NextResponse.json({ error: `${e.message} — confirm to run it for real`, code: 'confirm_write', risk: 'write' }, { status: 409 })
        throw e
      }
      // capture_schema: true folds the response into the reference's model;
      // "auto" only when the model is missing or sample-inferred (first test
      // backfills older references). Needs manage_references; never fails the test.
      if (capture_schema && (result.status ?? 200) < 400 && result.data !== undefined && result.data !== null) {
        try {
          const { fromSession } = await import('@/lib/services/context')
          const { captureReferenceSchema } = await import('@/lib/services/references')
          const responseSchema = await captureReferenceSchema(await fromSession(), reference_id, result.data, { onlyIfInferred: capture_schema === 'auto' })
          return NextResponse.json({ ...result, response_schema: responseSchema })
        } catch {
          // No permission or the write failed — the test result still stands.
        }
      }
      return NextResponse.json(result)
    } catch (e: any) {
      const message = e.message ?? 'Execution failed'
      const status = message === 'Reference not found' ? 404 : 500
      return NextResponse.json({ error: message }, { status })
    }
  }

  // The legacy { url, integration_id } form (send an integration's credentials
  // to any URL) is gone: references are tested by id only.
  return NextResponse.json({ error: 'reference_id required' }, { status: 400 })
}
