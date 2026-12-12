import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { fromSession, isServiceError, ServiceError } from '@/lib/services/context'
import type { AddressSource } from '@/lib/services/address-lookup'

/**
 * Shared handler of /api/address/autocomplete and /api/address/details
 * (signed-in people; public form links use
 * /api/public/forms/<token>/address). Session cookie auth, JSON only. The
 * body says where the control is (task / form / app page, or the designer
 * preview's connector) and the field; everything else — authorisation, the
 * connector from the saved field, tenant scoping, limits — is
 * lib/services/address-lookup.ts.
 */

const NAME = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)

export const AddressBody = z.object({
  task_id: z.string().uuid().optional(),
  form_id: z.string().uuid().optional(),
  app: z.string().min(1).max(80).optional(),
  page: z.string().min(1).max(80).optional(),
  draft: z.boolean().nullable().optional(),
  as_role: z.enum(['viewer', 'contributor']).nullable().optional(),
  /** Designer preview only (forms.edit / workflows.edit / apps.manage + View on the connector). */
  connector_id: z.string().uuid().optional(),
  field_key: NAME.optional(),
  query: z.string().max(400).optional(),
  id: z.string().min(1).max(2000).optional(),
  session_token: z.string().max(64).nullable().optional(),
  country: z.string().max(8).nullable().optional(),
}).strict()

export type AddressBodyInput = z.infer<typeof AddressBody>

const NO_STORE = { 'Cache-Control': 'no-store' }

/** The source a request names (one of task / form / app page / preview). */
export function addressSourceOf(body: AddressBodyInput): AddressSource {
  if (body.task_id) return { kind: 'task', task_id: body.task_id }
  if (body.form_id) return { kind: 'form', form_id: body.form_id }
  if (body.app && body.page) return { kind: 'app', app: body.app, page: body.page, draft: body.draft ?? null, as_role: body.as_role ?? null }
  if (body.connector_id) return { kind: 'preview', connector_id: body.connector_id }
  throw ServiceError.validation('task_id, form_id, app + page, or connector_id is required')
}

export function addressError(error: unknown, label: string) {
  if (isServiceError(error)) {
    const details = error.details as { retry_after_ms?: number } | undefined
    const headers: Record<string, string> = { ...NO_STORE }
    if (error.code === 'rate_limited' && details?.retry_after_ms) headers['Retry-After'] = String(Math.max(1, Math.ceil(details.retry_after_ms / 1000)))
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers })
  }
  console.error(`[address.${label}]`, error)
  return NextResponse.json({ error: 'Address suggestions are not available right now' }, { status: 500, headers: NO_STORE })
}

export async function handleAddressRequest(request: NextRequest, op: 'autocomplete' | 'details') {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return NextResponse.json({ error: 'Expected application/json' }, { status: 415, headers: NO_STORE })
  }
  const parsed = AddressBody.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: NO_STORE })
  const body = parsed.data
  try {
    const source = addressSourceOf(body)
    let ctx = await fromSession()
    if (source.kind === 'task') {
      // The task's workspace (RLS: only tasks the person can see), then act there.
      const { data: task } = await ctx.supabase.from('tasks').select('tenant_id').eq('id', source.task_id).maybeSingle()
      if (!task) throw ServiceError.notFound('Task not found')
      ctx = await fromSession({ tenantId: String((task as { tenant_id: string }).tenant_id) })
    }
    const svc = await import('@/lib/services/address-lookup')
    const result = op === 'autocomplete'
      ? await svc.addressSuggest(ctx, source, { field_key: body.field_key, query: body.query, session_token: body.session_token, country: body.country })
      : await svc.addressDetails(ctx, source, { field_key: body.field_key, id: body.id ?? '', session_token: body.session_token, country: body.country })
    return NextResponse.json(result, { headers: NO_STORE })
  } catch (error) {
    return addressError(error, op)
  }
}
